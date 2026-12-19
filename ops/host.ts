import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const host = process.argv[2];
if (process.argv.length !== 3 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(host) || host.length > 32) {
  throw new Error('Expected one host ID.');
}
const script = fileURLToPath(new URL('./create-vm.sh', import.meta.url));
type State = { type: 'state'; id: string; status: 'creating' | 'ready' | 'failed' };
let state: State | undefined;
let socket: WebSocket;

function publish() {
  if (state && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(state));
}

function createId(data: unknown) {
  if (typeof data !== 'string') return;
  let request;
  try {
    request = JSON.parse(data);
  } catch {
    return;
  }
  if (request?.type === 'create' && typeof request.id === 'string' &&
      /^ca-[a-f0-9]{12}$/.test(request.id) && Object.keys(request).length === 2) {
    return request.id;
  }
}

function connect() {
  const connection = new WebSocket(`ws://127.0.0.1:4311/host/${host}`);
  socket = connection;
  connection.onopen = publish;
  connection.onclose = () => setTimeout(connect, 1500);
  connection.onmessage = ({ data }) => {
    const id = createId(data);
    if (!id || state?.status === 'creating' || state?.id === id) return;
    state = { type: 'state', id, status: 'creating' };
    publish();
    const child = spawn('/bin/bash', [script, id], { stdio: 'ignore' });
    child.once('error', () => {}); // close also fires after a spawn error.
    child.once('close', code => {
      state = { type: 'state', id, status: code === 0 ? 'ready' : 'failed' };
      publish();
    });
  };
}

connect();
