import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import type { RunnerConfig, RunnerMessage, ServerMessage, View } from '../../packages/protocol/index.ts';
import { loadModelConfig, openSession } from './session.ts';

const { values } = parseArgs({ options: { 'coding-tools': { type: 'boolean' }, agent: { type: 'string' } } });
const guest = values['coding-tools'];
const id = values.agent ?? (guest ? hostname().replace(/^lima-/, '') : 'atlas');
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 32) throw new Error(`Invalid agent ID: ${id}`);
const state = join(homedir(), '.local/state/cloud-agents');
mkdirSync(state, { recursive: true, mode: 0o700 });
let socket: WebSocket;
let view: View;

function send(connection: WebSocket, message: ServerMessage) {
  if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
}

const model = await loadModelConfig();
const database = join(state, model ? `${id}-real.sqlite` : `${id}.sqlite`);
const configPath = join(state, `${id}-profile.json`);
const initialConfig: RunnerConfig = existsSync(configPath)
  ? JSON.parse(readFileSync(configPath, 'utf8'))
  : { name: id, instructions: '', coding: false };
const session = await openSession(database, next => {
  view = next;
  if (socket) send(socket, { type: 'view', view });
}, model, Boolean(guest && model), initialConfig);

function connect() {
  const endpoint = guest ? 'ws+unix:///var/lib/cloud-link/client.sock:' : 'ws://127.0.0.1:4311';
  const connection = new WebSocket(`${endpoint}/runner/${id}`);
  connection.onerror = event => console.error(event.message);
  socket = connection;
  connection.onopen = () => {
    send(connection, { type: 'catalog', catalog: session.catalog });
    send(connection, { type: 'view', view });
  };
  connection.onclose = () => setTimeout(connect, 1500);
  connection.onmessage = async event => {
    const message: RunnerMessage = JSON.parse(event.data.toString());
    if (message.type === 'configure') {
      try {
        const refreshed = session.configure(message.config);
        writeFileSync(configPath + '.tmp', JSON.stringify(message.config), { mode: 0o600 });
        renameSync(configPath + '.tmp', configPath);
        await refreshed;
      } catch (error) {
        console.error(error);
      }
      return;
    }
    const { type, id, author, text } = message;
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
