import { execFile } from 'node:child_process';
import type { StatsFs } from 'node:fs';
import { readFile, statfs } from 'node:fs/promises';
import { cpus, homedir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { Resources } from './index.ts';

type CpuTime = { idle: number; total: number };
let previous: CpuTime | undefined;

function singleFlight<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().finally(() => { pending = undefined; });
}

async function linuxCpu(): Promise<CpuTime> {
  const stat = await readFile('/proc/stat', 'utf8');
  // Guest time is already in user and nice. Time waiting for I/O is idle.
  const time = stat.split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const total = time.reduce((sum, value) => sum + value, 0);
  if (time.length !== 8 || !Number.isFinite(total)) throw new Error('Could not read CPU counters');
  return { idle: time[3] + time[4], total };
}

function macCpu(): CpuTime {
  let idle = 0, total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

// Capacity checks and telemetry share the same read within an inventory poll.
export const linuxAvailableMemory = singleFlight(async () => {
  const meminfo = await readFile('/proc/meminfo', 'utf8');
  const available = Number(meminfo.match(/^MemAvailable:\s+(\d+) kB$/m)?.[1]) * 1024;
  if (!Number.isFinite(available)) throw new Error('Could not read available memory');
  return available;
});

export const limaHome = resolve(process.env.LIMA_HOME || join(homedir(), '.lima'));
const exec = promisify(execFile);

async function limaFilesystem(path: string): Promise<StatsFs> {
  try {
    return await statfs(path);
  } catch (error) {
    // Before the first VM, use the nearest existing parent volume.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return limaFilesystem(dirname(path));
  }
}

export const limaCapacity = singleFlight(async () => {
  const [{ stdout }, storage] = await Promise.all([
    // Query the free percentage without applying pressure.
    exec('/usr/bin/memory_pressure', ['-Q'], { timeout: 5_000, killSignal: 'SIGKILL' }),
    limaFilesystem(limaHome),
  ]);
  const free = Number(stdout.match(/^System-wide memory free percentage: (\d+)%$/m)?.[1]);
  if (!(free >= 0 && free <= 100)) throw new Error('Could not read available memory');
  return { free, storage };
});

function snapshot(time: CpuTime, memory: number, available: number, disk: StatsFs): Resources {
  const prior = previous;
  previous = time;
  let cpu: number | null = null;
  if (prior) {
    const total = time.total - prior.total;
    const idle = time.idle - prior.idle;
    if (total > 0 && idle >= 0 && idle <= total) cpu = 100 * (total - idle) / total;
  }
  return {
    cpu,
    memory: { used: Math.max(0, memory - available), total: memory },
    disk: { used: (disk.blocks - disk.bfree) * disk.bsize, total: disk.blocks * disk.bsize },
  };
}

export const sampleResources = singleFlight(async () => {
  const memory = totalmem();
  if (process.platform === 'darwin') {
    const time = macCpu();
    const { free, storage } = await limaCapacity();
    return snapshot(time, memory, Math.round(memory * free / 100), storage);
  }
  if (process.platform !== 'linux') throw new Error('System resource sampling requires Linux or macOS');
  const [time, available, disk] = await Promise.all([linuxCpu(), linuxAvailableMemory(), statfs('/')]);
  return snapshot(time, memory, available, disk);
});
