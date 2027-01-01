import type { Resources } from '../../packages/protocol/index.ts';
import type { VmSize } from '../../packages/protocol/provisioning.ts';
import { settingsStore } from './settings.ts';

const hour = 60 * 60_000;
const day = 24 * hour;
const retention = 14;
const gib = 1024 ** 3;
type Peak = VmSize & { first: number; last: number; samples: number };
const pending = new Map<string, Peak & { cpuSum: number }>();
let initialized = false;
let pruned: number | undefined;

function store() {
  const db = settingsStore();
  if (!initialized) {
    db.exec(`CREATE TABLE IF NOT EXISTS resource_history (
      id TEXT NOT NULL, day INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
      samples INTEGER NOT NULL, cpus REAL NOT NULL, memory REAL NOT NULL, disk REAL NOT NULL,
      PRIMARY KEY (id, day)
    )`);
    initialized = true;
  }
  return db;
}

function save(id: string, { first, last, samples, cpus, memory, disk }: Peak) {
  store().prepare(`INSERT INTO resource_history VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id, day) DO UPDATE SET
      first = min(first, excluded.first), last = max(last, excluded.last), samples = samples + excluded.samples,
      cpus = max(cpus, excluded.cpus), memory = max(memory, excluded.memory), disk = max(disk, excluded.disk)`)
    .run(id, Math.floor(first / day), first, last, samples, cpus, memory, disk);
}

export function recordResources(id: string, { cpu, memory, disk }: Resources, vm: VmSize) {
  if (cpu === null || !(cpu >= 0 && cpu <= 100) ||
      ![memory.used, disk.used].every(value => Number.isFinite(value) && value >= 0)) return;
  const now = Date.now();
  const today = Math.floor(now / day);
  if (today !== pruned) {
    const oldest = today - retention + 1;
    store().prepare('DELETE FROM resource_history WHERE day < ?').run(oldest);
    for (const [key, peak] of pending) if (peak.first < oldest * day) pending.delete(key);
    pruned = today;
  }
  const cpus = vm.cpus * cpu / 100;
  const ram = memory.used / gib;
  const storage = disk.used / gib;
  const peak = pending.get(id);
  // Checkpoint at most once per hour. Keep only the peaks and count for each UTC day.
  if (!peak || Math.floor(peak.first / hour) !== Math.floor(now / hour)) {
    if (peak) save(id, peak);
    pending.set(id, { first: now, last: now, samples: 1, cpus: 0, cpuSum: cpus, memory: ram, disk: storage });
    return;
  }
  peak.last = now;
  peak.samples++;
  // Size for sustained CPU load rather than one busy 10-second sample.
  peak.cpuSum += cpus;
  if (peak.samples % 30 === 0) {
    peak.cpus = Math.max(peak.cpus, peak.cpuSum / 30);
    peak.cpuSum = 0;
  }
  peak.memory = Math.max(peak.memory, ram);
  peak.disk = Math.max(peak.disk, storage);
}

export function recommendedResources(id: string, vm: VmSize): VmSize | undefined {
  const oldest = Math.floor(Date.now() / day) - retention + 1;
  const rows = store().prepare('SELECT first, last, samples, cpus, memory, disk FROM resource_history WHERE id = ? AND day >= ?')
    .all(id, oldest) as Peak[];
  // At the normal cadence, 360 samples represent one hour of observation.
  const observed = rows.filter(peak => peak.samples >= 360);
  if (observed.length < 7 || Math.max(...observed.map(peak => peak.last)) - Math.min(...observed.map(peak => peak.first)) < 7 * day) return;
  const peak = pending.get(id);
  if (peak && peak.first >= oldest * day) rows.push(peak);
  const cpus = Math.max(...rows.map(peak => peak.cpus));
  const memory = Math.max(...rows.map(peak => peak.memory));
  const disk = Math.max(...rows.map(peak => peak.disk));
  return {
    cpus: Math.min(64, Math.max(1, Math.ceil(cpus / .75))),
    memory: Math.min(512, Math.max(2, Math.ceil(Math.max(memory / .8, memory + 1)))),
    disk: Math.max(vm.disk, Math.min(4096, Math.ceil(disk / .8))),
  };
}
