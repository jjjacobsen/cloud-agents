import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { revokeAndroidViewers, viewerResponse } from './viewers.ts';
import { maintenanceLimit } from '../../packages/protocol/revision.ts';
import type { Agent } from '../../packages/protocol/index.ts';
import type { CreateVm, HostCapacity as Capacity, HostInventory as Inventory, HostPlatform, Vm, VmSize as Size } from '../../packages/protocol/provisioning.ts';
import { finishTransfer, listBackups, prepareBackup, prepareInstallationVmBackup, prepareRestore, readBackup, type BackupMetadata } from './backups.ts';
import { agentNameConflict, backupMetadata, hasManagedProxmox, managedMachines, machineRecord, newAgentName, provisionJobs, rememberMachine, reserveRestoreName, restoreAgent, retireAgent, saveProvisionJob, settings } from './settings.ts';
export type Maintenance = 'update' | 'upgrade';
type Operation = {
  id: string; requestId: string; action: string; done?: (error?: string, rebooted?: boolean) => void;
  backupDone?: (error?: string) => void; installationDone?: (error?: string) => void; restore?: BackupMetadata; settled?: boolean;
};
type Progress = { id: string; name: string; action: 'backup' | 'restore' | 'start'; done?: boolean; error?: string };
const progress = new Map<string, Progress>();
type Host = { id: string; socket: WebSocket; inventory?: Inventory; updated: number; operations: Map<string, Operation> };
const hosts = new Map<string, Host>();
const finishingTransfers = new Map<string, Operation>();
const errors = new Map<string, string>();
let installationLocked = false;

export function installationBackupActive() {
  return installationLocked;
}

export function lockInstallationBackup() {
  installationLocked = true;
  return () => { installationLocked = false; };
}

function provisioningBusy(id: string) {
  return provisionJobs().some(job => job.host === id && (job.status === 'creating' || job.status === 'connecting'));
}

function busy(id: string) {
  return installationLocked || finishingTransfers.has(id) || Boolean(hosts.get(id)?.operations.size) || provisioningBusy(id);
}

function live(host: Host | undefined) {
  if (host?.socket.readyState === WebSocket.OPEN && Date.now() - host.updated < 35_000) return host.inventory;
}

export function androidHost(agent: string) {
  const record = machineRecord(agent);
  if (!record || record.kind === 'proxmox') return;
  const host = hosts.get(record.host);
  const android = live(host)?.android;
  if (android?.ready && android.assigned === agent) return host?.socket;
}

export function liveInventory(id: string) {
  return live(hosts.get(id));
}

export function hostInventory() {
  return new Map([...new Set([...hosts.keys(), ...finishingTransfers.keys()])].map(id =>
    [id, { inventory: live(hosts.get(id)), busy: busy(id) }]));
}

function hostCapacity({ cpus, memory, availableMemory, disk, availableDisk }: Inventory): Capacity {
  return { cpus, memory, availableMemory, disk, availableDisk };
}

function hostPlatform(inventory: Inventory): HostPlatform {
  return inventory.kind === 'proxmox'
    ? { kind: 'proxmox', node: inventory.node, storages: inventory.storages }
    : { kind: 'lima' };
}

function vmStorage(inventory: Inventory, id: unknown) {
  return inventory.kind === 'proxmox' ? inventory.storages.find(store => store.id === id) : undefined;
}

const proxmoxBackup = 'Cloud Agents archives do not support this VM. Back up and restore it in Proxmox VE';

export function vmBackupBlock(id: string) {
  const record = machineRecord(id);
  if (record && (record.kind === 'proxmox' || liveInventory(record.host)?.kind === 'proxmox')) return proxmoxBackup;
}

export function installationBackupBlock() {
  if (hasManagedProxmox() || [...hosts.values()].some(host => host.inventory?.kind === 'proxmox' && host.inventory.vms.length) ||
      provisionJobs().some(job => job.storage && job.status !== 'failed')) {
    return 'Full backups cannot include Proxmox VMs. Back up those VMs in Proxmox VE and back up the client separately';
  }
}

export function provisioning() {
  const available = [];
  for (const [id, host] of hosts) {
    const inventory = live(host);
    if (!inventory) continue;
    available.push({ id, busy: busy(id), ...hostPlatform(inventory), ...hostCapacity(inventory) });
  }
  return { hosts: available, jobs: provisionJobs() };
}

function size(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error('Check CPU, memory and disk sizes against available host resources');
  }
  return value;
}

function sendCreate(socket: WebSocket, id: string, { cpus, memory, disk }: Size, source?: string | null, storage?: string | null) {
  const resources = { type: 'create' as const, id, cpus, memory, disk };
  const request: CreateVm = storage ? { ...resources, storage } : { ...resources, source: source ?? undefined };
  socket.send(JSON.stringify(request));
}

export function createAgent(body: Record<string, unknown>, lookup: Lookup) {
  const { host, group, source } = body;
  if (typeof host !== 'string') throw new Error('Choose a host');
  const name = newAgentName(body.name, group);
  const entry = hosts.get(host);
  const capacity = live(entry);
  const sourceRecord = typeof source === 'string' ? machineRecord(source) : undefined;
  if (source !== undefined && (capacity?.kind === 'proxmox' || sourceRecord?.kind === 'proxmox')) {
    throw new Error('Cloud Agents can duplicate only Lima VMs. Create a new agent on Proxmox instead');
  }
  if (!entry || !capacity) throw new Error('Host offline');
  const storage = vmStorage(capacity, body.storage);
  if (capacity.kind === 'proxmox' && !storage) throw new Error('Choose an active Proxmox disk storage that supports VM images');
  if (busy(host)) throw new Error('Host busy');
  let sizes = body;
  if (source !== undefined) {
    if (typeof source !== 'string') throw new Error('Choose a source VM');
    const vm = capacity.vms.find(vm => vm.id === source);
    const current = lookup(source) as { runner: string } | undefined;
    if (!sourceRecord || sourceRecord.retired || sourceRecord.host !== host || !vm || !current) {
      throw new Error('Choose a managed source VM on this host');
    }
    if (vm.status !== 'stopped' || current.runner !== 'offline') throw new Error('The source VM must be stopped');
    sizes = vm;
  }
  const conflict = agentNameConflict(name);
  if (conflict) throw new Error(conflict);
  const id = 'ca-' + randomBytes(6).toString('hex');
  const vm = {
    id, cpus: size(sizes.cpus, 1, Math.min(64, capacity.cpus)),
    memory: size(sizes.memory, 1, Math.min(512, capacity.availableMemory)),
    disk: size(sizes.disk, 8, Math.min(4096, storage?.availableDisk ?? capacity.availableDisk)),
  };
  rememberMachine(host, vm, capacity.kind);
  saveProvisionJob({ id, host, name, status: 'creating', source, storage: storage?.id, group_id: typeof group === 'string' && group ? group : null });
  sendCreate(entry.socket, id, vm, source, storage?.id);
  return { id, name };
}

export function managing(id: string) {
  return installationLocked || [...finishingTransfers.values()].some(operation => operation.id === id) || [...hosts.values()].some(host => host.operations.has(id));
}

function run(host: Host, id: string, action: string, options?: Pick<Operation, 'restore' | 'done' | 'backupDone' | 'installationDone'> & { requestId?: string; resources?: Size }) {
  const requestId = options?.requestId ?? randomUUID();
  const operation = { id, requestId, action, restore: options?.restore, done: options?.done, backupDone: options?.backupDone, installationDone: options?.installationDone };
  errors.delete(id);
  host.operations.set(id, operation);
  host.socket.send(JSON.stringify({ type: 'manage', id, action, requestId, ...options?.resources }), error => {
    if (error && host.operations.get(id) === operation) void complete(host, operation, 'Could not send VM operation to host');
  });
}

export async function maintain(owner: string, id: string, action: Maintenance, reconnect: () => Promise<boolean>) {
  const host = hosts.get(owner);
  if (!host || !live(host)) throw new Error('Host offline');
  if (provisioningBusy(owner) || finishingTransfers.has(owner) || managing(id) || host.operations.size >= maintenanceLimit ||
      [...host.operations.values()].some(operation => !operation.done)) throw new Error('Host busy');
  try {
    const rebooted = await new Promise<boolean>((resolve, reject) => {
      run(host, id, action, { done: (error, rebooted) => error ? reject(new Error(error)) : resolve(rebooted === true) });
    });
    if (!await reconnect()) {
      const error = 'Runner did not reconnect';
      errors.set(id, error);
      throw new Error(error);
    }
    return rebooted;
  } finally {
    host.operations.delete(id);
  }
}

async function complete(host: Host, operation: Operation, error?: string, rebooted?: boolean) {
  if (operation.settled) return false;
  operation.settled = true;
  const { id, requestId, action, installationDone } = operation;
  if (action === 'restore' || action === 'backup') {
    // Publication and cleanup can outlast the host connection. Keep its slot until they finish.
    finishingTransfers.set(host.id, operation);
    try {
      if (!await finishTransfer(requestId, !error)) error ??= 'The archive transfer did not complete';
    } catch {
      error ??= 'Could not finish the backup transfer';
    } finally { finishingTransfers.delete(host.id); }
  }
  // Maintenance holds its slot until the runner check finishes.
  if (!operation.done) host.operations.delete(id);
  operation.done?.(error, rebooted);
  if (action === 'restore') reserveRestoreName(id);
  if (error) errors.set(id, error);
  if (installationDone) {
    installationDone(error);
    return !error;
  }
  const item = progress.get(id);
  if (item && !item.done && (action !== 'restore' || error)) {
    item.done = true;
    item.error = error;
    setTimeout(() => { if (progress.get(id) === item) progress.delete(id); }, 60_000).unref();
  }
  operation.backupDone?.(error);
  return !error;
}

type Lookup = (id: string) => object | undefined;

function restoreInfo(data: BackupMetadata, lookup: Lookup) {
  const { host, id, name } = data;
  const inventory = live(hosts.get(host));
  const record = machineRecord(id);
  const current = lookup(id) as { runner: string } | undefined;
  const vm = inventory?.vms.find(vm => vm.id === id);
  const existing = Boolean(current || vm);
  let reason = '';
  if (record?.kind === 'proxmox' || inventory?.kind === 'proxmox') reason = proxmoxBackup;
  else if (!inventory) reason = 'Original host offline';
  else if (record && record.host !== host) reason = 'Host does not match this agent';
  else if (busy(host) || managing(id)) reason = 'Host busy';
  else if (inventory.android?.assigned === id) reason = 'Detach the Android device first';
  else if (vm && vm.status !== 'stopped' || current && current.runner !== 'offline') reason = 'Stop the VM first';
  else if (!current) reason = agentNameConflict(name, id) ?? '';
  return { existing, canRestore: !reason, reason };
}

export async function backupStatus(lookup: Lookup) {
  const { backups: archives, storage } = await listBackups();
  const backups = archives.map(({ metadata, ...archive }) => metadata
    ? { ...archive, id: metadata.id, name: metadata.name, host: metadata.host, ...restoreInfo(metadata, lookup) }
    : { ...archive, canRestore: false, existing: false });
  return { backups, storage, operations: [...progress.values()] };
}

export async function restoreBackup(body: Record<string, unknown>, lookup: Lookup, authorized: () => boolean) {
  const { directory, file, version } = body;
  if (typeof directory !== 'string' || typeof file !== 'string' || typeof version !== 'string') throw new Error('Choose a backup');
  const { metadata: data, version: current } = await readBackup(directory, file);
  if (!authorized()) throw new Error('Administrator access required');
  if (version !== current) throw new Error('The backup changed');
  if (body.confirmation !== data.name) throw new Error('Enter the exact agent name');
  const { reason } = restoreInfo(data, lookup);
  if (reason) throw new Error(reason);
  const requestId = randomUUID();
  prepareRestore(requestId, directory, file, version);
  const currentName = settings().agents.find(agent => agent.id === data.id)?.name;
  if (!currentName) reserveRestoreName(data.id, data.name);
  progress.set(data.id, { id: data.id, name: currentName ?? data.name, action: 'restore' });
  run(hosts.get(data.host)!, data.id, 'restore', { requestId, restore: data });
}

function readyForBackup(status: string, runner: Agent['status']) {
  return status === 'stopped' && runner === 'offline' || status === 'running' && (runner === 'idle' || runner === 'finished');
}

type InstallationVm = Pick<Vm, 'id' | 'arch' | 'status'> & { host: string };

export function installationVmPlan(ready: (id: string, status: string) => boolean) {
  const jobs = provisionJobs();
  if (installationLocked || finishingTransfers.size || [...hosts.keys()].some(busy) || jobs.some(job => ['creating', 'connecting'].includes(job.status))) return;
  const machines = managedMachines();
  const registered = new Set(settings().agents.map(agent => agent.id));
  const owners = new Map(machines.map(vm => [vm.id, vm.host]));
  for (const [host, entry] of hosts) {
    const inventory = live(entry);
    if (!inventory || inventory.vms.some(vm => owners.get(vm.id) !== host)) return;
  }
  const plan: InstallationVm[] = [];
  for (const { id, host } of machines) {
    const inventory = live(hosts.get(host));
    if (!inventory) return;
    const vm = inventory.vms.find(vm => vm.id === id);
    // Failed creates leave a reservation even after the next job replaces the failed one.
    if (!vm && !registered.has(id)) continue;
    if (!vm || !ready(id, vm.status)) return;
    plan.push({ id, host, arch: vm.arch, status: vm.status });
  }
  return plan;
}

export async function captureInstallationVm(vm: InstallationVm, destination: string) {
  const { id, host: owner, status } = vm;
  const host = hosts.get(owner);
  const inventory = live(host);
  if (!host || inventory?.kind === 'proxmox' || inventory?.vms.find(vm => vm.id === id)?.status !== status) {
    throw new Error('A host or VM changed state during the backup');
  }
  const requestId = randomUUID();
  prepareInstallationVmBackup(requestId, backupMetadata(id, true), destination);
  await new Promise<void>((resolve, reject) => {
    run(host, id, 'backup', { requestId, installationDone: error => error ? reject(new Error(error)) : resolve() });
  });
}

function startBackup(host: Host, { id, name }: Agent, rolling?: string, backupDone?: Operation['backupDone']) {
  const requestId = randomUUID();
  prepareBackup(requestId, backupMetadata(id), rolling);
  progress.set(id, { id, name, action: 'backup' });
  run(host, id, 'backup', { requestId, backupDone });
}

export function scheduleBackup(agent: Agent, rolling: string | undefined, begin: () => void, done: (error?: string) => void) {
  const record = machineRecord(agent.id);
  if (!record || record.retired || managing(agent.id) || busy(record.host)) return false;
  const host = hosts.get(record.host);
  const vm = live(host)?.vms.find(vm => vm.id === agent.id);
  if (!host || !vm || !readyForBackup(vm.status, agent.status)) return false;
  begin();
  try {
    startBackup(host, agent, rolling, done);
  } catch (error) {
    done(error instanceof Error && !('code' in error) ? error.message : 'Could not prepare the backup');
  }
  return true;
}

export function machine(agent: Agent, working: boolean, command?: Record<string, unknown>) {
  const { id, name } = agent;
  const record = machineRecord(id);
  const owner = record?.host ?? '';
  const host = hosts.get(owner);
  const inventory = live(host);
  const vm = inventory?.vms.find(vm => vm.id === id);
  const status = !record ? 'unmanaged' : !inventory ? 'host-offline' : vm?.status ?? 'unknown';
  const action = host?.operations.get(id)?.action;
  const kind = inventory?.kind ?? record?.kind;
  const disk = inventory?.kind === 'proxmox' ? vmStorage(inventory, vm?.storage) : inventory;
  const availableDisk = disk?.availableDisk ?? 0;
  const backupBlock = kind === 'proxmox' ? proxmoxBackup : undefined;
  if (!command) return {
    host: owner, name, status, kind, node: inventory?.kind === 'proxmox' ? inventory.node : undefined,
    arch: vm?.arch, storage: vm?.storage, runner: working ? 'running' : agent.status,
    cpus: record?.cpus ?? 0, memory: record?.memory ?? 0, disk: record?.disk ?? 0,
    capacity: inventory && { ...hostCapacity(inventory), disk: disk?.disk ?? 0, availableDisk },
    android: inventory?.android, busy: busy(owner), action, error: errors.get(id), backupBlock,
    backupComplete: progress.get(id)?.action === 'backup' && progress.get(id)?.done,
  };
  const operation = command.action;
  if (operation === 'backup' && backupBlock) throw new Error(backupBlock);
  if (kind === 'proxmox' && (operation === 'attach-android' || operation === 'detach-android')) {
    throw new Error('Android devices require a Lima host. Use a Lima agent to access Android');
  }
  if (!host || !inventory || !vm) throw new Error('No connected host manages this VM');
  if (busy(owner)) throw new Error('Host busy');
  if (working || agent.status === 'running') throw new Error('Wait for the agent to finish');
  const android = inventory.android;
  if (operation === 'attach-android' || operation === 'detach-android') {
    if (!android) throw new Error('This host has no Android device');
    if (operation === 'attach-android') {
      if (android.assigned) throw new Error('The Android device is already assigned');
      if (status !== 'running' || (agent.status !== 'idle' && agent.status !== 'finished')) {
        throw new Error('Start the VM and wait for the agent to be idle');
      }
      if (command.confirmation !== true) throw new Error('Confirm Android device access first');
    } else if (android.assigned !== id) throw new Error('The Android device is not assigned to this agent');
    run(host, id, operation);
    return { ok: true };
  }
  if (operation === 'backup') {
    if (!readyForBackup(status, agent.status)) throw new Error('Wait for an idle agent or stop the VM first');
    startBackup(host, agent);
    return { ok: true };
  }
  if (operation === 'resize') {
    if (status !== 'stopped' || agent.status !== 'offline') throw new Error('The VM must be stopped');
    const cpus = size(command.cpus, 1, Math.min(64, Math.max(vm.cpus, inventory.cpus)));
    const memory = size(command.memory, 1, Math.min(512, Math.max(vm.memory, inventory.availableMemory)));
    if (inventory.kind === 'proxmox' && !disk && typeof command.disk === 'number' && command.disk > vm.disk) {
      throw new Error('Disk growth requires an active Proxmox VM image storage');
    }
    const diskSize = size(command.disk, 8, Math.min(4096, vm.disk + availableDisk));
    if (diskSize < vm.disk) throw new Error('The disk cannot be reduced');
    run(host, id, operation, { resources: { cpus, memory, disk: diskSize } });
    return { ok: true };
  }
  if (operation !== 'start' && operation !== 'restart' && operation !== 'stop' && operation !== 'delete') throw new Error('Invalid VM action');
  const stopped = operation === 'start' || operation === 'delete';
  if (status !== (stopped ? 'stopped' : 'running') || (stopped && agent.status !== 'offline')) {
    throw new Error(stopped ? 'The VM must be stopped' : 'The VM must be running');
  }
  if (operation === 'delete') {
    if (android?.assigned === id) throw new Error('Detach the Android device first');
    if (command.confirmation !== name) throw new Error('Enter the exact agent name');
  }
  run(host, id, operation);
  return { ok: true };
}

export function registerHost(socket: WebSocket, id: string, removed: (id: string) => void, sync: () => void) {
  if (hosts.has(id)) return socket.close(4003);
  const host: Host = { id, socket, updated: 0, operations: new Map() };
  hosts.set(id, host);
  socket.on('close', () => {
    for (const operation of host.operations.values()) {
      void complete(host, operation, 'Host disconnected. Check the VM state before retrying');
    }
    hosts.delete(id);
    if (host.inventory?.android?.ready) sync();
  });
  socket.on('message', async data => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { return socket.close(1007); }
    if (message?.type === 'viewerFrame' || message?.type === 'viewerGesture' || message?.type === 'viewerExit') {
      return viewerResponse(socket, message);
    }
    if (message?.type === 'inventory') {
      if (!Array.isArray(message.vms) || ![message.cpus, message.memory, message.disk, message.availableMemory, message.availableDisk].every(Number.isFinite)) return socket.close(1007);
      const inventory: Inventory = message;
      const { android } = inventory;
      if (inventory.kind === 'proxmox') {
        if (typeof inventory.node !== 'string' || !inventory.node || android !== undefined || !Array.isArray(inventory.storages) ||
            inventory.storages.some(store => !store || typeof store.id !== 'string' || !store.id ||
              ![store.disk, store.availableDisk].every(value => Number.isFinite(value) && value >= 0))) return socket.close(1007);
      } else if (inventory.kind !== undefined && inventory.kind !== 'lima' || android !== undefined && (
          !android || typeof android.name !== 'string' || typeof android.serial !== 'string' ||
          typeof android.ready !== 'boolean' || (android.assigned !== undefined && typeof android.assigned !== 'string'))) return socket.close(1007);
      for (const vm of inventory.vms) {
        if (!vm || typeof vm.id !== 'string' || ![vm.cpus, vm.memory, vm.disk].every(Number.isFinite) ||
            inventory.kind === 'proxmox' && (vm.arch !== 'x86_64' || vm.storage !== undefined && typeof vm.storage !== 'string')) return socket.close(1007);
      }
      if (!host.inventory) {
        const pending = provisionJobs().find(job => job.host === id && job.status === 'creating');
        if (pending) {
          const record = machineRecord(pending.id);
          if (record && Boolean(pending.storage) === (inventory.kind === 'proxmox')) {
            sendCreate(socket, pending.id, record, pending.source, pending.storage);
          } else saveProvisionJob({ ...pending, status: 'failed' });
        }
      }
      for (const vm of inventory.vms) rememberMachine(id, vm, inventory.kind);
      const previous = host.inventory?.android;
      host.inventory = inventory;
      host.updated = Date.now();
      if (previous?.ready && (!android?.ready || previous.assigned !== android.assigned)) revokeAndroidViewers(socket);
      if (previous?.ready !== android?.ready || previous?.assigned !== android?.assigned) sync();
      return;
    }
    if (message?.type === 'managed') {
      const operation = host.operations.get(message.id);
      if (!operation || operation.requestId !== message.requestId || operation.action !== message.action) return;
      if (!await complete(host, operation, message.ok === true ? undefined : message.error || 'VM operation failed', message.rebooted)) return;
      if (operation.restore) {
        restoreAgent(operation.restore);
        sync();
        progress.get(operation.id)!.action = 'start';
        run(host, operation.id, 'start');
      } else if (operation.action === 'delete') {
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
