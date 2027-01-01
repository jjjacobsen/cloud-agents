import type { Resources } from './index.ts';

export type VmSize = { cpus: number; memory: number; disk: number };
export type HostCapacity = VmSize & { availableMemory: number; availableDisk: number };
export type HostStorage = { id: string; disk: number; availableDisk: number };
export type VmArch = 'aarch64' | 'x86_64';
export const validVmArch = (arch: unknown): arch is VmArch => arch === 'aarch64' || arch === 'x86_64';
export const validKvmId = (id: unknown): id is string => typeof id === 'string' && id.length === 15 && /^ca-[a-f0-9]{12}$/.test(id);
export type HostPlatform = { kind: 'lima' } | { kind: 'kvm'; arch: VmArch } | { kind: 'proxmox'; node: string; storages: HostStorage[] };
export type HostAndroid = { name: string; serial: string; assigned?: string; ready: boolean };
export type Vm = VmSize & { id: string; revision: string; arch: string; status: 'running' | 'stopped' | 'unknown'; storage?: string; isolated?: boolean };
export type HostInventory = HostCapacity & { type: 'inventory'; revision: string; resources?: Resources } & (
  { kind?: 'lima'; vms: (Vm & { isolated?: false })[]; android?: HostAndroid } |
  { kind: 'kvm'; arch: VmArch; vms: (Vm & { arch: VmArch })[]; android?: never } |
  { kind: 'proxmox'; node: string; storages: HostStorage[]; vms: (Vm & { arch: 'x86_64'; isolated?: false })[]; android?: never }
);
export type CreateVm = VmSize & { type: 'create'; id: string } & (
  { source?: string; storage?: never } | { storage: string; source?: never }
);

const kvmCreationStages = [
  'check-request', 'copy-disk', 'configure-vm', 'boot-vm', 'check-guest', 'reboot-vm',
  'prepare-clone', 'install-runner', 'update-runner', 'start-runner', 'finish-setup',
] as const;
export type KvmCreationStage = typeof kvmCreationStages[number];
export const validKvmCreationStage = (stage: unknown): stage is KvmCreationStage =>
  kvmCreationStages.some(value => value === stage);
export type CreateVmState = { type: 'state'; id: string; status: 'creating' | 'ready' | 'failed'; stage?: KvmCreationStage };
export type PendingProvisioning = { id: string; name: string; status: 'creating' | 'connecting' };
export type ProvisioningJob = Pick<PendingProvisioning, 'id' | 'name'> & {
  host: string; status: PendingProvisioning['status'] | 'ready' | 'failed'; stage?: KvmCreationStage; hostConnected: boolean;
};
