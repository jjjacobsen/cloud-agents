import { verify } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BrokerIdentity, BrokerResult } from '../../packages/protocol/broker.ts';

const socketPath = join(homedir(), '.local/state/cloud-agents-client/broker.sock');

export function recheckBroker() {
  const req = request({ socketPath, path: '/recheck', method: 'POST', signal: AbortSignal.timeout(5000) }, res => res.resume());
  req.on('error', () => console.error('Broker access refresh unavailable'));
  req.end();
}

export function brokerRequest(identity: BrokerIdentity, action: Record<string, unknown>) {
  return new Promise<BrokerResult>((resolve, reject) => {
    const req = request({ socketPath, path: '/control', method: 'POST', signal: AbortSignal.timeout(25_000) }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { reject(new Error('Invalid broker response')); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ identity, action }));
  });
}

// Never proxy ordinary HTTP, headers, or a caller-specified path to the broker control socket.
export function bridgeBroker(req: IncomingMessage, socket: Duplex, id: string, host: string) {
  const key = req.headers['sec-websocket-key'];
  if (!key || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return socket.destroy();
  const time = req.headers['x-broker-time'];
  const signature = req.headers['x-broker-signature'];
  const file = join(homedir(), '.config/cloud-agents/broker-relays', host + '.pub');
  if (typeof time !== 'string' || !/^\d{13}$/.test(time) || Math.abs(Date.now() - Number(time)) > 60_000 ||
      typeof signature !== 'string' || !existsSync(file)) return socket.destroy();
  try {
    if (!verify(null, Buffer.from([`/broker/${id}`, key, time].join('\n')), {
      key: readFileSync(file), type: 'spki', format: 'der',
    }, Buffer.from(signature, 'base64'))) return socket.destroy();
  } catch {
    return socket.destroy();
  }
  const upstream = request({ socketPath, path: `/broker/${id}`, agent: false, headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key,
  } });
  socket.on('error', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
  upstream.on('response', res => { res.destroy(); socket.destroy(); });
  upstream.on('upgrade', (res, peer, head) => {
    if (socket.destroyed) return peer.destroy();
    peer.on('error', () => peer.destroy());
    peer.on('close', () => socket.destroy());
    socket.on('close', () => peer.destroy());
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${res.headers['sec-websocket-accept']}\r\n\r\n`);
    if (head.length) socket.write(head);
    socket.pipe(peer).pipe(socket);
  });
  upstream.end();
}
