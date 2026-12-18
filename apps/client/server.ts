import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';
import type { Agent, ServerMessage } from '../../packages/protocol/index.ts';

function asset(name: string) {
  return readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
}

const files = new Map([
  ['/', ['text/html', asset('index.html')]],
  ['/style.css', ['text/css', asset('style.css')]],
  ['/app.ts', ['text/javascript', stripTypeScriptTypes(asset('app.ts'))]],
]);

const http = createServer((req, res) => {
  const file = files.get(req.url!);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': file[0] + '; charset=utf-8',
    'Content-Security-Policy': "default-src 'self'",
    'Cache-Control': 'no-store',
  });
  res.end(file[1]);
});

const sockets = new WebSocketServer({ noServer: true, clientTracking: false });
const offline = JSON.stringify({ type: 'offline' } satisfies ServerMessage);
type Registration = { info: Agent; latest: string; runner?: WebSocket };
const agents = new Map<string, Registration>();
const directory = new Set<WebSocket>();
const live = new Map<WebSocket, string>();

function agentList() {
  const entries = [...agents.values()].map(({ info }) => info);
  return JSON.stringify({ type: 'agents', agents: entries.sort((a, b) => a.id.localeCompare(b.id)) });
}

function publishAgents() {
  const message = agentList();
  for (const peer of directory) {
    if (peer.readyState === WebSocket.OPEN) peer.send(message);
  }
}

http.on('upgrade', (req, socket, head) => {
  const list = req.url === '/agents';
  const [, route, id] = req.url?.match(/^\/(runner|live)\/(?=[a-z0-9-]{1,32}$)([a-z0-9]+(?:-[a-z0-9]+)*)$/) ?? [];
  const browser = (list || route === 'live') && req.headers.origin === 'http://' + req.headers.host
    && /^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host!);
  const runner = route === 'runner' && !req.headers.origin && !agents.get(id)?.runner;
  if (!browser && !runner) return socket.destroy();

  sockets.handleUpgrade(req, socket, head, peer => {
    peer.on('error', () => peer.terminate());
    if (list) {
      directory.add(peer);
      peer.on('close', () => directory.delete(peer));
      peer.send(agentList());
      return;
    }
    if (browser) {
      live.set(peer, id);
      peer.on('close', () => live.delete(peer));
      peer.send(agents.get(id)?.latest ?? offline);
      peer.on('message', data => {
        const target = agents.get(id)?.runner;
        if (target?.readyState === WebSocket.OPEN) target.send(data.toString());
      });
      return;
    }

    const known = agents.get(id);
    const entry: Registration = known ?? {
      info: {
        id,
        name: id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' '),
        status: 'offline',
      },
      latest: offline,
    };
    entry.runner = peer;
    if (!known) {
      agents.set(id, entry);
      publishAgents();
    }

    function broadcast(message: string) {
      for (const [client, target] of live) {
        if (target === id && client.readyState === WebSocket.OPEN) client.send(message);
      }
    }
    function setStatus(status: Agent['status']) {
      if (entry.info.status === status) return;
      entry.info.status = status;
      publishAgents();
    }
    peer.on('message', data => {
      const message = data.toString();
      const parsed: ServerMessage = JSON.parse(message);
      if (parsed.type === 'view') {
        entry.latest = message;
        setStatus(parsed.view.status);
      }
      broadcast(message);
    });
    peer.on('close', () => {
      entry.runner = undefined;
      entry.latest = offline;
      setStatus('offline');
      broadcast(offline);
    });
  });
});

http.listen(4310, '127.0.0.1');
