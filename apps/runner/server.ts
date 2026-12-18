import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ClientMessage, ServerMessage, View } from '../../packages/protocol/index.ts';
import { loadModelConfig, openSession } from './session.ts';

const state = join(homedir(), '.local/state/cloud-agents');
mkdirSync(state, { recursive: true, mode: 0o700 });
let socket: WebSocket;
let view: View;

function send(connection: WebSocket, message: ServerMessage) {
  if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
}

const model = await loadModelConfig();
const database = join(state, model ? 'atlas-real.sqlite' : 'atlas.sqlite');
const session = await openSession(database, next => {
  view = next;
  if (socket) send(socket, { type: 'view', view });
}, model);

function connect() {
  const connection = new WebSocket('ws://127.0.0.1:4311/runner');
  socket = connection;
  connection.onopen = () => send(connection, { type: 'view', view });
  connection.onclose = () => setTimeout(connect, 1500);
  connection.onmessage = async event => {
    const { type, id, author, text }: ClientMessage = JSON.parse(event.data);
    if (type !== 'submit' || typeof id !== 'string' || typeof author !== 'string' || typeof text !== 'string' || !text.trim()) return;
    try {
      await session.submit(id, author, text);
      send(connection, { type: 'ack', id });
    } catch (error) {
      console.error(error);
      send(connection, { type: 'error', id, message: 'Could not submit prompt' });
    }
  };
}

connect();
async function stop() {
  socket.onclose = null;
  socket.close();
  await session.close();
  process.exit(0);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
