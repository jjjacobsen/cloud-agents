import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { BrokerCall, BrokerCatalog } from '../../packages/protocol/broker.ts';
import { LimitError } from './broker-usage.ts';

const failed = 'Credential broker request failed';
const limitMessage = (error: LimitError) => `Credential broker limit: ${error.message}`;
const grace = 60_000;
const replayLimit = 64 * 1024 * 1024;
const callLimit = 32;
type Stream = {
  connection: string;
  controller: AbortController;
  seq: number;
  ack: number;
  done: boolean;
  settled: boolean;
  finish: (error?: string) => void;
  frames: Map<number, { text: string; bytes: number }>;
};
type Link = { peer?: WebSocket; expiry?: NodeJS.Timeout; streams: Map<string, Stream>; bytes: number };

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const validSeq = (seq: number) => Number.isSafeInteger(seq) && seq >= 0;
function validCall(call: BrokerCall | undefined): call is BrokerCall {
  return Boolean(call && ['chat', 'image', 'classify', 'search', 'contents'].includes(call.op)
    && validId(call.id) && typeof call.model === 'string' && call.model.length <= 512 && 'input' in call
    && (call.sessionId === undefined || (call.op === 'chat' && validId(call.sessionId))));
}

export function listenStreams(server: Server, run: (agent: string, call: BrokerCall, emit: (value: unknown) => void, signal: AbortSignal,
    settled: (blocked?: LimitError) => void) => Promise<void>, allowed: (agent: string, id: string) => boolean, catalog: (agent: string) => BrokerCatalog[]) {
  const sockets = new WebSocketServer({ noServer: true });
  const links = new Map<string, Link>();

  function send(peer: WebSocket | undefined, text: string) {
    if (peer?.readyState === WebSocket.OPEN) peer.send(text);
  }

  function publishCatalog(agent: string, peer: WebSocket | undefined) {
    if (peer?.readyState !== WebSocket.OPEN) return;
    try {
      peer.send(JSON.stringify({ type: 'catalog', entries: catalog(agent) }));
    } catch {
      // Reconnect to retry if the broker cannot read the current grants.
      peer.terminate();
    }
  }

  function discard(link: Link, id: string, stream: Stream) {
    link.streams.delete(id);
    for (const { bytes } of stream.frames.values()) link.bytes -= bytes;
    stream.frames.clear();
    if (!stream.done) stream.controller.abort();
  }

  function ack(link: Link, id: string, stream: Stream, seq: number) {
    for (let n = stream.ack + 1; n <= seq; n++) {
      link.bytes -= stream.frames.get(n)!.bytes;
      stream.frames.delete(n);
    }
    stream.ack = seq;
    if (stream.done && seq === stream.seq) discard(link, id, stream);
  }

  function start(agent: string, link: Link, id: string, call: BrokerCall) {
    const controller = new AbortController();
    const stream: Stream = { connection: call.id, controller, seq: 0, ack: 0, done: false, settled: false, finish, frames: new Map() };
    link.streams.set(id, stream);
    function push(text: string, bytes: number) {
      stream.frames.set(++stream.seq, { text, bytes });
      link.bytes += bytes;
      send(link.peer, text);
    }
    function finish(error?: string) {
      if (stream.done || controller.signal.aborted) return;
      stream.done = true;
      const text = JSON.stringify({ type: 'end', id, seq: stream.seq + 1, error });
      push(text, Buffer.byteLength(text));
    }
    function settled(blocked?: LimitError) {
      // The provider call is complete even if its end frame has not been sent yet.
      stream.settled = true;
      if (!blocked) return;
      for (const [otherAgent, otherLink] of links) {
        if (blocked.scope === 'agent' && otherAgent !== agent) continue;
        for (const other of otherLink.streams.values()) {
          if (other.settled || other.done || other.connection !== call.id) continue;
          other.finish(limitMessage(blocked));
          other.controller.abort(blocked);
        }
      }
    }
    void (async () => {
      try {
        // Only use a session within its authenticated VM and connection scope.
        const sessionId = call.sessionId && createHash('sha256').update(JSON.stringify([agent, call.id, call.sessionId])).digest('hex');
        await run(agent, { ...call, sessionId }, value => {
          if (stream.done || controller.signal.aborted) return;
          const text = JSON.stringify({ type: 'delta', id, seq: stream.seq + 1, value });
          const bytes = Buffer.byteLength(text);
          if (link.bytes + bytes > replayLimit) {
            finish(failed);
            controller.abort();
            return;
          }
          push(text, bytes);
        }, controller.signal, settled);
        finish();
      } catch (error) {
        finish(error instanceof LimitError ? limitMessage(error) : failed);
      }
    })();
  }

  server.on('upgrade', (req, socket, head) => {
    // The private Unix proxy constructs this path from the scoped VM ID.
    const agent = req.url?.match(/^\/broker\/(?=[a-z0-9-]{1,32}$)([a-z0-9]+(?:-[a-z0-9]+)*)$/)?.[1];
    if (!agent || req.headers.origin !== undefined) return socket.destroy();
    sockets.handleUpgrade(req, socket, head, peer => {
      let link: Link | undefined;
      let alive = true;
      const hello = setTimeout(() => peer.terminate(), 10_000).unref();
      const heartbeat = setInterval(() => {
        if (!alive) return peer.terminate();
        alive = false;
        peer.ping();
      }, 15_000).unref();
      peer.on('ping', () => { alive = true; });
      peer.on('pong', () => { alive = true; });
      peer.on('error', () => peer.terminate());
      peer.on('close', () => {
        clearTimeout(hello);
        clearInterval(heartbeat);
        if (!link || link.peer !== peer) return;
        link.peer = undefined;
        const detached = link;
        detached.expiry = setTimeout(() => {
          links.delete(agent);
          for (const [id, stream] of detached.streams) discard(detached, id, stream);
        }, grace).unref();
      });
      peer.on('message', (data, binary) => {
        if (binary || (link && link.peer !== peer)) return peer.terminate();
        alive = true;
        let message;
        try { message = JSON.parse(data.toString()); }
        catch { return peer.terminate(); }
        if (!link) {
          if (message?.type !== 'resume' || !Array.isArray(message.calls) || message.calls.length > callLimit) return peer.terminate();
          const cursors = new Map<string, number>();
          for (const call of message.calls) {
            if (!validId(call?.id) || !validSeq(call.seq) || cursors.has(call.id)) return peer.terminate();
            cursors.set(call.id, call.seq);
          }
          clearTimeout(hello);
          link = links.get(agent) ?? { streams: new Map(), bytes: 0 };
          clearTimeout(link.expiry);
          const previous = link.peer;
          link.peer = peer;
          links.set(agent, link);
          previous?.terminate();
          send(peer, '{"type":"ready"}');
          for (const [id, stream] of link.streams) {
            if (!cursors.has(id)) discard(link, id, stream);
          }
          for (const [id, seq] of cursors) {
            const stream = link.streams.get(id);
            if (!stream || !allowed(agent, stream.connection) || seq < stream.ack || seq > stream.seq) {
              if (stream) discard(link, id, stream);
              send(peer, JSON.stringify({ type: 'lost', id }));
              continue;
            }
            ack(link, id, stream, seq);
            for (const { text } of stream.frames.values()) send(peer, text);
          }
          return publishCatalog(agent, peer);
        }
        const id = message?.id;
        if (!validId(id)) return peer.terminate();
        const stream = link.streams.get(id);
        switch (message.type) {
          case 'call':
            if (stream || !validCall(message.call)) return peer.terminate();
            if (link.streams.size >= callLimit) return send(peer, JSON.stringify({ type: 'lost', id }));
            return start(agent, link, id, message.call);
          case 'cancel':
            if (stream) discard(link, id, stream);
            return;
          case 'ack':
            if (!validSeq(message.seq) || (stream && (message.seq < stream.ack || message.seq > stream.seq))) return peer.terminate();
            if (stream) ack(link, id, stream, message.seq);
            return;
          default: return peer.terminate();
        }
      });
    });
  });

  return (replaced?: string) => {
    for (const [agent, link] of links) {
      for (const [id, stream] of link.streams) {
        if (replaced === stream.connection || !allowed(agent, stream.connection)) {
          discard(link, id, stream);
          send(link.peer, JSON.stringify({ type: 'lost', id }));
        }
      }
      publishCatalog(agent, link.peer);
    }
  };
}
