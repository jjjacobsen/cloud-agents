import type { Resources } from './index.ts';

export type VmSize = { cpus: number; memory: number; disk: number };
export type HostCapacity = VmSize & { availableMemory: number; availableDisk: number };
export type HostStorage = { id: string; disk: number; availableDisk: number };
export type HostPlatform = { kind: 'lima' } | { kind: 'proxmox'; node: string; storages: HostStorage[] };
export type HostAndroid = { name: string; serial: string; assigned?: string; ready: boolean };
export type Vm = VmSize & { id: string; revision: string; arch: string; status: 'running' | 'stopped' | 'unknown'; storage?: string };
export type HostInventory = HostCapacity & { type: 'inventory'; revision: string; resources?: Resources } & (
  { kind?: 'lima'; vms: Vm[]; android?: HostAndroid } |
  { kind: 'proxmox'; node: string; storages: HostStorage[]; vms: (Vm & { arch: 'x86_64' })[]; android?: never }
);
export type CreateVm = VmSize & { type: 'create'; id: string } & (
  { source?: string; storage?: never } | { storage: string; source?: never }
);
