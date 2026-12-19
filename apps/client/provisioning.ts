import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import { provisionJobs, saveProvisionJob, slugFor, settings } from './settings.ts';

const hosts = new Map<string, WebSocket>();

export function provisioning() {
  const jobs = provisionJobs();
  return {
    hosts: [...hosts.keys()].map(id => ({
      id, busy: jobs.some(job => job.host === id && ['creating', 'connecting'].includes(job.status)),
    })),
    jobs,
  };
}

export function createAgent(body: Record<string, unknown>) {
  const { host, name } = body;
  if (typeof host !== 'string' || typeof name !== 'string' || !slugFor(name) || name.trim().length > 64) {
    throw new Error('Choose a host and enter a name with letters or numbers');
  }
  const socket = hosts.get(host);
  if (socket?.readyState !== WebSocket.OPEN) throw new Error('Host offline');
  const pending = provisionJobs().filter(job => job.status === 'creating' || job.status === 'connecting');
  if (pending.some(job => job.host === host)) throw new Error('Host busy');
  if ([...settings().agents, ...pending].some(agent => slugFor(agent.name) === slugFor(name))) {
    throw new Error('That agent URL is already in use');
  }
  const id = 'ca-' + randomBytes(6).toString('hex');
  saveProvisionJob({ id, host, name: name.trim(), status: 'creating' });
  socket.send(JSON.stringify({ type: 'create', id }));
  return { id };
}

export function registerHost(socket: WebSocket, host: string) {
  if (hosts.has(host)) return socket.close(4003);
  hosts.set(host, socket);
  const pending = provisionJobs().find(job => job.host === host && job.status === 'creating');
  if (pending) socket.send(JSON.stringify({ type: 'create', id: pending.id }));
  socket.on('close', () => hosts.delete(host));
  socket.on('message', data => {
    const message = JSON.parse(data.toString());
    const job = provisionJobs().find(item => item.host === host);
    if (!job || job.status === 'ready' || message.type !== 'state') return;
    if (message.id !== job.id) return;
    if (message.status === 'failed' || message.status === 'ready') {
      saveProvisionJob({ ...job, status: message.status === 'ready' ? 'connecting' : 'failed' });
    }
  });
}
