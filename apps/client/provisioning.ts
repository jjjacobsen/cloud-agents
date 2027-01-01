import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { revokeAndroidViewers, viewerResponse } from './viewers.ts';
import { maintenanceLimit } from '../../packages/protocol/revision.ts';
import type { Agent } from '../../packages/protocol/index.ts';
import { validKvmCreationStage, validKvmId, validVmArch, type CreateVm, type HostCapacity as Capacity, type HostInventory as Inventory,
  type HostPlatform, type KvmCreationStage, type PendingProvisioning, type ProvisioningJob, type Vm, type VmSize as Size } from '../../packages/protocol/provisioning.ts';
import { finishTransfer, listBackups, prepareBackup, prepareInstallationVmBackup, prepareRestore, readBackup, type BackupMetadata } from './backups.ts';
import { agentNameConflict, backupMetadata, hasManagedProxmox, managedMachines, machineRecord, newAgentName, provisionJobs, rememberMachine, reserveRestoreName, restoreAgent, retireAgent, saveProvisionJob, settings } from './settings.ts';
export type Maintenance = 'update' | 'upgrade';
type Operation = {
  id: string; requestId: string; action: string; done?: (error?: string, rebooted?: boolean) => void;
  backupDone?: (error?: string) => void; installationDone?: (error?: string) => void; restore?: BackupMetadata; settled?: boolean;
};
type Progress = { id: string; name: string; action: 'backup' | 'restore' | 'start'; done?: boolean; error?: string };
const progress = new Map<string, Progress>();
type Host = { id: string; socket: WebSocket; inventory?: Inventory; updated: number; operations: Map<string, Operation>;
  creation?: { id: string; stage: KvmCreationStage } };
const hosts = new Map<string, Host>();
const finishingTransfers = new Map<string, Operation>();
const errors = new Map<string, string>();
let installationLocked = false;
let provisioningChanged: (() => void) | undefined;
const inventoryLifetime = 35_000;

export function onProvisioningChange(listener: () => void) {
  provisioningChanged = listener;
}

function saveJob(job: Parameters<typeof saveProvisionJob>[0]) {
  saveProvisionJob(job);
  provisioningChanged?.();
}

export function pendingProvisioning(): PendingProvisioning[] {
  return provisionJobs().flatMap(({ id, name, status }) =>
    status === 'creating' || status === 'connecting' ? [{ id, name, status }] : []);
}

export function runnerProvisioned(id: string) {
  const job = provisionJobs().find(job => job.id === id);
  // A KVM runner can send its first view before the worker finishes setting up the VM.
  if (job?.status === 'connecting' || job?.status === 'creating' && machineRecord(id)?.kind !== 'kvm') {
    saveJob({ ...job, status: 'ready' });
  }
}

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
  if (host?.socket.readyState === WebSocket.OPEN && Date.now() - host.updated < inventoryLifetime) return host.inventory;
}

export function androidHost(agent: string) {
  const record = machineRecord(agent);
  if (!record || record.retired || record.kind !== 'lima') return;
  const host = hosts.get(record.host);
  const android = live(host)?.android;
  if (android?.ready && android.assigned === agent) return host?.socket;
}

export function liveInventory(id: string) {
  return live(hosts.get(id));
}

function isolatedKvmVms(inventory: Inventory | undefined) {
  return inventory?.kind === 'kvm' ? inventory.vms.filter(vm => vm.status === 'running' && vm.isolated === true) : [];
}

export function memberGrantAvailable(id: string) {
  const record = machineRecord(id);
  if (!record || record.retired || record.kind !== 'kvm') return false;
  return isolatedKvmVms(liveInventory(record.host)).some(vm => vm.id === id);
}

export function hostInventory() {
  return new Map([...new Set([...hosts.keys(), ...finishingTransfers.keys()])].map(id =>
    [id, { inventory: live(hosts.get(id)), busy: busy(id) }]));
}

function hostCapacity({ cpus, memory, availableMemory, disk, availableDisk }: Inventory): Capacity {
  return { cpus, memory, availableMemory, disk, availableDisk };
}

function hostPlatform(inventory: Inventory): HostPlatform {
  if (inventory.kind === 'proxmox') return { kind: 'proxmox', node: inventory.node, storages: inventory.storages };
  if (inventory.kind === 'kvm') return { kind: 'kvm', arch: inventory.arch };
  return { kind: 'lima' };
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
  const jobs = provisionJobs().map<ProvisioningJob>(({ id, name, host, status }) => {
    const entry = hosts.get(host);
    const stage = entry?.creation?.id === id ? entry.creation.stage : undefined;
    return { id, name, host, status, stage, hostConnected: entry?.socket.readyState === WebSocket.OPEN };
  });
  return { hosts: available, jobs };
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
    throw new Error('Cloud Agents can duplicate only Lima or Linux KVM VMs. Create a new agent on Proxmox instead');
  }
  if (!entry || !capacity) throw new Error('Host offline');
  const storage = vmStorage(capacity, body.storage);
  if (capacity.kind === 'proxmox' && !storage) throw new Error('Choose an active Proxmox disk storage that supports VM images');
  if (capacity.kind !== 'proxmox' && body.storage !== undefined) throw new Error('Disk storage selection requires Proxmox');
  if (busy(host)) throw new Error('Host busy');
  let sizes = body;
  if (source !== undefined) {
    if (typeof source !== 'string') throw new Error('Choose a source VM');
    const vm = capacity.vms.find(vm => vm.id === source);
    const current = lookup(source) as { runner: string } | undefined;
    if (!sourceRecord || sourceRecord.retired || sourceRecord.host !== host || sourceRecord.kind !== (capacity.kind ?? 'lima') || !vm || !current) {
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
  saveJob({ id, host, name, status: 'creating', source, storage: storage?.id, group_id: typeof group === 'string' && group ? group : null });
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
  else if ((data.kind ?? 'lima') !== (inventory.kind ?? 'lima') || (record && record.kind !== (inventory.kind ?? 'lima'))) {
    reason = 'Backup requires its original host type';
  } else if (inventory.kind === 'kvm' && data.arch !== inventory.arch) reason = 'Backup requires its original CPU architecture';
  else if (busy(host) || managing(id)) reason = 'Host busy';
  else if (inventory.android?.assigned === id) reason = 'Detach the Android device first';
  else if (vm && vm.status !== 'stopped' || current && current.runner !== 'offline') reason = 'Stop the VM first';
  else reason = agentNameConflict(name, id) ?? '';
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
  reserveRestoreName(data.id, data.name);
  progress.set(data.id, { id: data.id, name: currentName ?? data.name, action: 'restore' });
  run(hosts.get(data.host)!, data.id, 'restore', { requestId, restore: data });
}

function readyForBackup(status: string, runner: Agent['status']) {
  return status === 'stopped' && runner === 'offline' || status === 'running' && (runner === 'idle' || runner === 'finished');
}

type InstallationVm = Pick<Vm, 'id' | 'arch' | 'status'> & { host: string; kind: HostPlatform['kind'] };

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
  for (const { id, host, kind } of machines) {
    const inventory = liveInventory(host);
    if (!inventory || (inventory.kind ?? 'lima') !== kind) return;
    const vm = inventory.vms.find(vm => vm.id === id);
    // Failed creates leave a reservation even after the next job replaces the failed one.
    if (!vm && !registered.has(id)) continue;
    if (!vm || !ready(id, vm.status)) return;
    plan.push({ id, host, kind, arch: vm.arch, status: vm.status });
  }
  return plan;
}

export async function captureInstallationVm(vm: InstallationVm, destination: string) {
  const { id, host: owner, kind, status, arch } = vm;
  const host = hosts.get(owner);
  const inventory = live(host);
  const current = inventory?.vms.find(vm => vm.id === id);
  if (!host || !inventory || kind === 'proxmox' || kind !== (inventory.kind ?? 'lima') || current?.status !== status || current.arch !== arch) {
    throw new Error('A host or VM changed state during the backup');
  }
  const requestId = randomUUID();
  prepareInstallationVmBackup(requestId, archiveMetadata(inventory, id, true), destination);
  await new Promise<void>((resolve, reject) => {
    run(host, id, 'backup', { requestId, installationDone: error => error ? reject(new Error(error)) : resolve() });
  });
}

function archiveMetadata(inventory: Inventory, id: string, installation = false): BackupMetadata {
  const metadata = backupMetadata(id, installation);
  return inventory.kind === 'kvm' ? { ...metadata, kind: 'kvm', arch: inventory.arch } : metadata;
}

function startBackup(host: Host, inventory: Inventory, { id, name }: Agent, rolling?: string, backupDone?: Operation['backupDone']) {
  const requestId = randomUUID();
  prepareBackup(requestId, archiveMetadata(inventory, id), rolling);
  progress.set(id, { id, name, action: 'backup' });
  run(host, id, 'backup', { requestId, backupDone });
}

export function scheduleBackup(agent: Agent, rolling: string | undefined, begin: () => void, done: (error?: string) => void) {
  const record = machineRecord(agent.id);
  if (!record || record.retired || managing(agent.id) || busy(record.host)) return false;
  const host = hosts.get(record.host);
  const inventory = live(host);
  const vm = inventory?.vms.find(vm => vm.id === agent.id);
  if (!host || !inventory || inventory.kind === 'proxmox' || !vm || !readyForBackup(vm.status, agent.status)) return false;
  begin();
  try {
    startBackup(host, inventory, agent, rolling, done);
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
  const kind = record?.kind;
  const disk = inventory?.kind === 'proxmox' ? vmStorage(inventory, vm?.storage) : inventory;
  const availableDisk = disk?.availableDisk ?? 0;
  const backupBlock = kind === 'proxmox' ? proxmoxBackup : undefined;
  if (!command) return {
    host: owner, name, status, kind, node: inventory?.kind === 'proxmox' ? inventory.node : undefined,
    arch: vm?.arch, hostArch: inventory?.kind === 'kvm' ? inventory.arch : undefined,
    isolated: kind === 'kvm' ? vm?.status === 'running' && vm.isolated === true : undefined,
    storage: vm?.storage, runner: working ? 'running' : agent.status,
    cpus: record?.cpus ?? 0, memory: record?.memory ?? 0, disk: record?.disk ?? 0,
    capacity: inventory && { ...hostCapacity(inventory), disk: disk?.disk ?? 0, availableDisk },
    android: inventory?.android, busy: busy(owner), action, error: errors.get(id), backupBlock,
    backupComplete: progress.get(id)?.action === 'backup' && progress.get(id)?.done,
  };
  const operation = command.action;
  if (operation === 'backup' && backupBlock) throw new Error(backupBlock);
  if (kind !== 'lima' && (operation === 'attach-android' || operation === 'detach-android')) {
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
    startBackup(host, inventory, agent);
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

export function registerHost(socket: WebSocket, id: string, removed: (id: string) => void, sync: () => void, runnerReady?: (id: string) => boolean) {
  if (hosts.has(id)) return socket.close(4003);
  const host: Host = { id, socket, updated: 0, operations: new Map() };
  let expires: NodeJS.Timeout | undefined;
  hosts.set(id, host);
  socket.on('close', () => {
    clearTimeout(expires);
    for (const operation of host.operations.values()) {
      void complete(host, operation, 'Host disconnected. Check the VM state before retrying');
    }
    hosts.delete(id);
    if (host.inventory?.android?.ready || isolatedKvmVms(host.inventory).length) sync();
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
      const kind = inventory.kind ?? 'lima';
      if (host.inventory && kind !== (host.inventory.kind ?? 'lima')) return socket.close(1007);
      if (inventory.kind === 'proxmox') {
        if (typeof inventory.node !== 'string' || !inventory.node || android !== undefined || !Array.isArray(inventory.storages) ||
            inventory.storages.some(store => !store || typeof store.id !== 'string' || !store.id ||
              ![store.disk, store.availableDisk].every(value => Number.isFinite(value) && value >= 0))) return socket.close(1007);
      } else if (inventory.kind === 'kvm') {
        if (!validVmArch(inventory.arch) || android !== undefined ||
            host.inventory?.kind === 'kvm' && host.inventory.arch !== inventory.arch) return socket.close(1007);
      } else if (inventory.kind !== undefined && inventory.kind !== 'lima' || android !== undefined && (
          !android || typeof android.name !== 'string' || typeof android.serial !== 'string' ||
          typeof android.ready !== 'boolean' || (android.assigned !== undefined && typeof android.assigned !== 'string'))) return socket.close(1007);
      const vmIds = new Set<string>();
      for (const vm of inventory.vms) {
        if (!vm || typeof vm.id !== 'string' || vmIds.has(vm.id) || ![vm.cpus, vm.memory, vm.disk].every(Number.isFinite) ||
            typeof vm.arch !== 'string' || !['running', 'stopped', 'unknown'].includes(vm.status) ||
            (vm.isolated !== undefined && typeof vm.isolated !== 'boolean') ||
            (vm.isolated === true && inventory.kind !== 'kvm') ||
            inventory.kind === 'kvm' && (!validKvmId(vm.id) || vm.arch !== inventory.arch || vm.storage !== undefined) ||
            inventory.kind === 'proxmox' && (vm.arch !== 'x86_64' || vm.storage !== undefined && typeof vm.storage !== 'string')) return socket.close(1007);
        const record = machineRecord(vm.id);
        if (record && (record.host !== id || record.kind !== kind)) return socket.close(1007);
        vmIds.add(vm.id);
      }
      if (!host.inventory) {
        if (managedMachines().some(record => record.host === id && record.kind !== kind)) return socket.close(1007);
        const pending = provisionJobs().find(job => job.host === id && job.status === 'creating');
        if (pending) {
          const record = machineRecord(pending.id);
          if (record?.kind === kind && Boolean(pending.storage) === (kind === 'proxmox')) {
            sendCreate(socket, pending.id, record, pending.source, pending.storage);
          } else saveJob({ ...pending, status: 'failed' });
        }
      }
      for (const vm of inventory.vms) rememberMachine(id, vm, kind);
      const previous = host.inventory?.android;
      const grantable = new Set(isolatedKvmVms(live(host)).map(vm => vm.id));
      const isolated = isolatedKvmVms(inventory);
      host.inventory = inventory;
      host.updated = Date.now();
      clearTimeout(expires);
      if (isolated.length) expires = setTimeout(sync, inventoryLifetime).unref();
      if (previous?.ready && (!android?.ready || previous.assigned !== android.assigned)) revokeAndroidViewers(socket);
      if (previous?.ready !== android?.ready || previous?.assigned !== android?.assigned ||
          grantable.size !== isolated.length || isolated.some(vm => !grantable.has(vm.id))) sync();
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
    if (message?.type !== 'state' || !['creating', 'ready', 'failed'].includes(message.status)) return;
    const job = provisionJobs().find(item => item.host === id);
    if (!job || job.status === 'ready' || message.id !== job.id) return;
    if (machineRecord(job.id)?.kind === 'kvm' && validKvmCreationStage(message.stage)) {
      host.creation = { id: job.id, stage: message.stage };
    }
    if (job.status !== 'creating' || message.status === 'creating') return;
    saveJob({ ...job, status: message.status === 'failed' ? 'failed' : runnerReady?.(job.id) ? 'ready' : 'connecting' });
  });
}
