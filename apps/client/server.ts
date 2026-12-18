import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';
import type { ServerMessage } from '../../packages/protocol/index.ts';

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

const sockets = new WebSocketServer({ noServer: true });
let runner: WebSocket | undefined;
let latest = JSON.stringify({ type: 'offline' } satisfies ServerMessage);

http.on('upgrade', (req, socket, head) => {
  const browser = req.url === '/live' && req.headers.origin === 'http://' + req.headers.host
    && /^(localhost|127\.0\.0\.1):\d+$/.test(req.headers.host!);
  const agent = req.url === '/runner' && !req.headers.origin && !runner;
  if (!browser && !agent) return socket.destroy();

  sockets.handleUpgrade(req, socket, head, peer => {
    peer.on('error', () => peer.terminate());
    if (browser) {
      peer.send(latest);
      peer.on('message', data => runner?.send(data.toString()));
      return;
    }

    runner = peer;
    function broadcast(message: string) {
      for (const client of sockets.clients) {
        if (client !== peer && client.readyState === WebSocket.OPEN) client.send(message);
      }
    }
    peer.on('message', data => {
      const message = data.toString();
      if (JSON.parse(message).type === 'view') latest = message;
      broadcast(message);
    });
    peer.on('close', () => {
      runner = undefined;
      latest = JSON.stringify({ type: 'offline' });
      broadcast(latest);
    });
  });
});

http.listen(4310, '127.0.0.1');
