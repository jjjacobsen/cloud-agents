import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { BrokerCall } from '../../packages/protocol/broker.ts';

const failed = 'Credential broker request failed';
export const brokerOffline = 'Credential broker is offline. Check the connection in settings';
const grace = 60_000;
const callLimit = 32;
type Pending = { seq: number; emit: (value: unknown) => void; finish: (error?: unknown) => void };
const pending = new Map<string, Pending>();
const listeners = new Set<(online: boolean) => void>();
let started = false;
let connected: WebSocket | undefined;
let ready: WebSocket | undefined;
let generation = 0;
let expiry: NodeJS.Timeout | undefined;

export function brokerLinkGeneration() {
  return ready?.readyState === WebSocket.OPEN ? generation : 0;
}

function cancel(id: string) {
  if (connected?.readyState === WebSocket.OPEN) connected.send(JSON.stringify({ type: 'cancel', id }));
}

export function onBrokerChange(listener: (online: boolean) => void): void {
  listeners.add(listener);
}

export async function brokerCall(call: BrokerCall, emit: (value: unknown) => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const peer = ready;
  if (peer?.readyState !== WebSocket.OPEN) throw new Error(brokerOffline);
  // Reserve a slot so a grant change can refresh the catalog even during parallel calls.
  if (pending.size >= (call.op === 'catalog' ? callLimit : callLimit - 1)) throw new Error(failed);
  const id = randomUUID();
  const text = JSON.stringify({ type: 'call', id, call });
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  function finish(error?: unknown) {
    pending.delete(id);
    signal?.removeEventListener('abort', abort);
    if (error === undefined) resolve();
    else reject(error);
  }
  function abort() {
    finish(signal!.reason);
    cancel(id);
  }
  pending.set(id, { seq: 0, emit, finish });
  signal?.addEventListener('abort', abort, { once: true });
  // After this attempt, only resume this ID. A lost send does not prove the broker did not run it.
  peer.send(text, error => { if (error) peer.terminate(); });
  return promise;
}

export function startBrokerLink(id: string): void {
  if (started) return;
  if (!/^(?=[a-z0-9-]{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw new Error('Invalid broker agent ID');
  started = true;
  function changed(online: boolean) {
    for (const listener of listeners) listener(online);
  }
  function connect() {
    const peer = new WebSocket(`ws+unix:///var/lib/cloud-link/client.sock:/broker/${id}`, { handshakeTimeout: 10_000 });
    let alive = true;
    const hello = setTimeout(() => peer.terminate(), 10_000).unref();
    peer.on('open', () => {
      const calls = Array.from(pending, ([id, { seq }]) => ({ id, seq }));
      peer.send(JSON.stringify({ type: 'resume', calls }));
      connected = peer;
    });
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
      if (connected === peer) connected = undefined;
      if (ready === peer) {
        ready = undefined;
        changed(false);
      }
      if (pending.size && !expiry) {
        expiry = setTimeout(() => {
          expiry = undefined;
          for (const [id, request] of pending) {
            request.finish(new Error(failed));
            cancel(id);
          }
        }, grace).unref();
      }
      setTimeout(connect, 1500).unref();
    });
    peer.on('message', (data, binary) => {
      if (binary) return peer.terminate();
      alive = true;
      let message;
      try { message = JSON.parse(data.toString()); }
      catch { return peer.terminate(); }
      if (message?.type === 'ready') {
        if (ready === peer) return peer.terminate();
        clearTimeout(hello);
        clearTimeout(expiry);
        expiry = undefined;
        ready = peer;
        generation++;
        return;
      }
      if (ready !== peer) return peer.terminate();
      if (message?.type === 'change') return changed(true);
      const request = pending.get(message?.id);
      if (!request) return;
      if (message.type === 'lost') return request.finish(new Error(failed));
      if (message.type !== 'delta' && message.type !== 'end') return peer.terminate();
      const seq = message.seq;
      if (!Number.isSafeInteger(seq) || seq < 1 || seq > request.seq + 1) return peer.terminate();
      if (seq === request.seq + 1) {
        request.seq = seq;
        if (message.type === 'delta') {
          try { request.emit(message.value); }
          catch {
            request.finish(new Error(failed));
            cancel(message.id);
            return;
          }
        } else {
          const error = message.error;
          request.finish(error === undefined ? undefined : new Error(
            typeof error === 'string' && error.startsWith('Credential broker limit: ') ? error : failed));
        }
      }
      peer.send(JSON.stringify({ type: 'ack', id: message.id, seq: request.seq }));
    });
  }
  connect();
}
