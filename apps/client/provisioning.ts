import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { Agent } from '../../packages/protocol/index.ts';
import { machineRecord, provisionJobs, rememberMachine, retireAgent, saveProvisionJob, slugFor, settings } from './settings.ts';

type Size = { cpus: number; memory: number; disk: number };
type Vm = Size & { id: string; arch: string; status: 'running' | 'stopped' | 'unknown' };
type Inventory = Size & { availableMemory: number; availableDisk: number; vms: Vm[] };
type Operation = { id: string; requestId: string; action: string };
type Host = { socket: WebSocket; inventory?: Inventory; updated: number; operation?: Operation };
const hosts = new Map<string, Host>();
const errors = new Map<string, string>();

function busy(id: string) {
  return Boolean(hosts.get(id)?.operation) || provisionJobs().some(job => job.host === id && (job.status === 'creating' || job.status === 'connecting'));
}

function live(host: Host | undefined) {
  if (host?.socket.readyState === WebSocket.OPEN && Date.now() - host.updated < 35_000) return host.inventory;
}

export function provisioning() {
  const available = [];
  for (const [id, host] of hosts) {
    const inventory = live(host);
    if (!inventory) continue;
    const { cpus, memory, availableMemory, disk, availableDisk } = inventory;
    available.push({ id, busy: busy(id), cpus, memory, availableMemory, disk, availableDisk });
  }
  return { hosts: available, jobs: provisionJobs() };
}

function size(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error('Check CPU, memory and disk sizes against available host resources');
  }
  return value;
}

function sendCreate(socket: WebSocket, id: string, { cpus, memory, disk }: Size) {
  socket.send(JSON.stringify({ type: 'create', id, cpus, memory, disk }));
}

export function createAgent(body: Record<string, unknown>) {
  const { host, name } = body;
  if (typeof host !== 'string' || typeof name !== 'string' || !slugFor(name) || name.trim().length > 64) {
    throw new Error('Choose a host and enter a name with letters or numbers');
  }
  const entry = hosts.get(host);
  const capacity = live(entry);
  if (!entry || !capacity) throw new Error('Host offline');
  if (busy(host)) throw new Error('Host busy');
  const pending = provisionJobs().filter(job => job.status === 'creating' || job.status === 'connecting');
  if ([...settings().agents, ...pending].some(agent => slugFor(agent.name) === slugFor(name))) {
    throw new Error('That agent URL is already in use');
  }
  const id = 'ca-' + randomBytes(6).toString('hex');
  const vm = {
    id, cpus: size(body.cpus, 1, Math.min(64, capacity.cpus)),
    memory: size(body.memory, 1, Math.min(512, capacity.availableMemory)),
    disk: size(body.disk, 8, Math.min(4096, capacity.availableDisk)),
  };
  rememberMachine(host, vm);
  saveProvisionJob({ id, host, name: name.trim(), status: 'creating' });
  sendCreate(entry.socket, id, vm);
  return { id };
}

export function managing(id: string) {
  return [...hosts.values()].some(host => host.operation?.id === id);
}

export function machine(agent: Agent, working: boolean, command?: Record<string, unknown>) {
  const { id, name } = agent;
  const record = machineRecord(id);
  const owner = record?.host ?? '';
  const host = hosts.get(owner);
  const inventory = live(host);
  const vm = inventory?.vms.find(vm => vm.id === id);
  const status = !record ? 'unmanaged' : !inventory ? 'host-offline' : vm?.status ?? 'unknown';
  const action = host?.operation?.id === id ? host.operation.action : undefined;
  if (!command) return {
    host: owner, name, status, arch: vm?.arch, runner: working ? 'running' : agent.status,
    cpus: record?.cpus ?? 0, memory: record?.memory ?? 0, disk: record?.disk ?? 0,
    busy: busy(owner), action, error: errors.get(id),
  };
  if (!host || !vm) throw new Error('No connected host manages this VM');
  if (busy(owner)) throw new Error('Host busy');
  if (working || agent.status === 'running') throw new Error('Wait for the agent to finish');
  const operation = command.action;
  if (operation !== 'start' && operation !== 'restart' && operation !== 'stop' && operation !== 'delete') throw new Error('Invalid VM action');
  const stopped = operation === 'start' || operation === 'delete';
  if (status !== (stopped ? 'stopped' : 'running') || (stopped && agent.status !== 'offline')) {
    throw new Error(stopped ? 'The VM must be stopped' : 'The VM must be running');
  }
  if (operation === 'delete' && command.confirmation !== name) throw new Error('Enter the exact agent name');
  errors.delete(id);
  host.operation = { id, requestId: randomUUID(), action: operation };
  host.socket.send(JSON.stringify({ type: 'manage', ...host.operation }));
  return { ok: true };
}

export function registerHost(socket: WebSocket, id: string, removed: (id: string) => void) {
  if (hosts.has(id)) return socket.close(4003);
  const host: Host = { socket, updated: 0 };
  hosts.set(id, host);
  const pending = provisionJobs().find(job => job.host === id && job.status === 'creating');
  if (pending) {
    const record = machineRecord(pending.id);
    if (record) sendCreate(socket, pending.id, record);
    else saveProvisionJob({ ...pending, status: 'failed' });
  }
  socket.on('close', () => {
    if (host.operation) errors.set(host.operation.id, 'Host disconnected. Check the VM state before retrying');
    hosts.delete(id);
  });
  socket.on('message', data => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { return socket.close(1007); }
    if (message?.type === 'inventory') {
      if (!Array.isArray(message.vms) || ![message.cpus, message.memory, message.disk, message.availableMemory, message.availableDisk].every(Number.isFinite)) return socket.close(1007);
      const inventory: Inventory = message;
      for (const vm of inventory.vms) {
        if (!vm || typeof vm.id !== 'string' || ![vm.cpus, vm.memory, vm.disk].every(Number.isFinite)) return socket.close(1007);
        rememberMachine(id, vm);
      }
      host.inventory = inventory;
      host.updated = Date.now();
      return;
    }
    if (message?.type === 'managed') {
      const operation = host.operation;
      if (!operation || operation.id !== message.id || operation.requestId !== message.requestId || operation.action !== message.action) return;
      host.operation = undefined;
      if (message.ok !== true) errors.set(operation.id, message.error || 'VM operation failed');
      else if (operation.action === 'delete') {
        retireAgent(operation.id);
        removed(operation.id);
      }
      return;
    }
    if (message?.type !== 'state') return;
    const job = provisionJobs().find(item => item.host === id);
    if (!job || job.status === 'ready' || message.id !== job.id) return;
    if (message.status === 'failed' || message.status === 'ready') {
      saveProvisionJob({ ...job, status: message.status === 'ready' ? 'connecting' : 'failed' });
    }
  });
}
