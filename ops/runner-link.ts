// Terminate the guest's HTTP upgrade on the worker. The guest controls neither
// the upstream route nor the host, even if its tools have VM administrator access.
import { createPrivateKey, sign } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';

const [vm, socket, ...options] = process.argv.slice(2);
if (!vm || !socket || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(vm)) throw new Error('Invalid VM name or socket');
const relayKey = options[0] === '--relay-key' ? createPrivateKey({
  key: readFileSync(options.splice(0, 2)[1]), format: 'der', type: 'pkcs8',
}) : undefined;
const target = options[0] === '--target' ? options.splice(0, 2)[1] : `lima-${vm}`;
const runnerPath = `/runner/${vm}`;
const brokerPath = `/broker/${vm}`;
const directory = mkdtempSync('/tmp/cloud-link-');
const local = `${directory}/runner.sock`;
process.on('exit', () => rmSync(directory, { recursive: true }));

const server = createServer((_, res) => res.writeHead(403).end());
server.on('upgrade', (req, guest, head) => {
  const key = req.headers['sec-websocket-key'];
  const path = req.url;
  if (path !== runnerPath && (path !== brokerPath || req.headers.origin !== undefined)) return guest.destroy();
  if (!key || head.length) return guest.destroy();
  const headers: Record<string, string> = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key };
  if (path === brokerPath) {
    if (!relayKey || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return guest.destroy();
    const time = String(Date.now());
    headers['X-Broker-Time'] = time;
    headers['X-Broker-Signature'] = sign(null, Buffer.from([path, key, time].join('\n')), relayKey).toString('base64');
  }
  const upstream = request({
    host: '127.0.0.1', port: process.env.CLOUD_KVM_LOCAL === '1' ? 4310 : 4311, path, agent: false,
    headers,
  });
  guest.on('error', () => guest.destroy());
  guest.on('close', () => upstream.destroy());
  upstream.on('error', () => guest.destroy());
  upstream.on('response', res => { res.destroy(); guest.destroy(); });
  upstream.on('upgrade', (res, web, data) => {
    if (guest.destroyed) return web.destroy();
    web.on('error', () => web.destroy());
    web.on('close', () => guest.destroy());
    guest.on('close', () => web.destroy());
    guest.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${res.headers['sec-websocket-accept']}\r\n\r\n`);
    if (data.length) guest.write(data);
    web.pipe(guest).pipe(web);
  });
  upstream.end();
});
server.listen(local, () => {
  const ssh = spawn('ssh', [...options, '-R', `${socket}:${local}`, target, `chmod 660 ${socket} && exec sleep infinity`], { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => ssh.kill(signal));
  ssh.on('exit', code => process.exit(code ?? 1));
});
