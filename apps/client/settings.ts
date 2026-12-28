import { chmodSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupMetadata } from './backups.ts';
import type { Settings, ModelCatalog, ModelChoice } from '../../packages/protocol/index.ts';
import type { ImageModel } from '../../packages/protocol/media.ts';

const system = readFileSync(new URL('../../packages/protocol/system.md', import.meta.url), 'utf8').trim();
let database: DatabaseSync | undefined;
export const catalogs = new Map<string, ModelCatalog>();

export function slugFor(name: string) {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
}

function checkedSlug(name: string) {
  const slug = slugFor(name);
  if (!slug || name.length > 64) throw new Error('Use a name with letters or numbers and at most 64 characters');
  return slug;
}

function choice(value: unknown, catalog: ModelCatalog, parent?: ModelChoice): ModelChoice | undefined {
  if (value == null) return;
  const { provider, modelId, thinking } = value as ModelChoice;
  const inherit = parent && modelId === '' && provider === '';
  const selected = inherit ? parent : { provider, modelId };
  const model = catalog.models.find(entry => entry.id === selected.modelId && entry.provider === selected.provider);
  const level = thinking === '' && parent ? parent.thinking : thinking;
  if (!model || (level !== '' && !model.levels.includes(level))) throw new Error('Unsupported model or thinking level');
  return { provider, modelId, thinking };
}

function imageChoice(value: unknown, catalog: ModelCatalog): ImageModel {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
    !('provider' in value) || typeof value.provider !== 'string' || !value.provider ||
    !('modelId' in value) || typeof value.modelId !== 'string' || !value.modelId ||
    !catalog.imageModels?.some(model => model.provider === value.provider && model.modelId === value.modelId)) {
    throw new Error('Unsupported image model');
  }
  return { provider: value.provider, modelId: value.modelId };
}

function store() {
  if (database) return database;
  const dir = join(homedir(), '.local', 'state', 'cloud-agents-client');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'settings.sqlite');
  closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path, { timeout: 1000 });
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = db.prepare('PRAGMA table_info(agents)').all();
    const legacy = columns.some(row => row.name === 'profile');
    // Keep the original rows and their profile references intact.
    if (legacy) db.exec('ALTER TABLE agents RENAME TO legacy_agents');
    db.exec(`
      CREATE TABLE IF NOT EXISTS machines (
        id TEXT PRIMARY KEY, host TEXT NOT NULL, cpus INTEGER NOT NULL, memory REAL NOT NULL, disk REAL NOT NULL,
        retired INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS provisioning (
        host TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, source TEXT
      );
      CREATE TABLE IF NOT EXISTS backup_schedules (
        id TEXT PRIMARY KEY, config TEXT NOT NULL, rolling TEXT NOT NULL, due INTEGER,
        last INTEGER, error TEXT, retry INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS global_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), instructions TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, choices TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO global_settings VALUES (1, '') ON CONFLICT(id) DO NOTHING;
    `);
    if (!db.prepare('PRAGMA table_info(provisioning)').all().some(row => row.name === 'source')) {
      db.exec('ALTER TABLE provisioning ADD COLUMN source TEXT');
    }
    if (legacy) {
      const choices = columns.some(row => row.name === 'choices') ? 'a.choices' : "'{}'";
      db.exec(`
        INSERT INTO agents (id, name, instructions, choices)
        SELECT a.id, a.name,
          CASE
            WHEN coalesce(p.instructions, '') = '' THEN a.instructions
            WHEN a.instructions = '' THEN p.instructions
            ELSE p.instructions || char(10, 10) || a.instructions
          END,
          ${choices}
        FROM legacy_agents a LEFT JOIN profiles p ON p.id = a.profile
      `);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  return database = db;
}

export { store as settingsStore };

type Machine = { id: string; host: string; cpus: number; memory: number; disk: number; retired: number };

export function machineRecord(id: string) {
  return store().prepare('SELECT * FROM machines WHERE id = ?').get(id) as Machine | undefined;
}

export function rememberMachine(host: string, vm: Omit<Machine, 'host' | 'retired'>) {
  store().prepare(`INSERT INTO machines (id, host, cpus, memory, disk) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET cpus = excluded.cpus, memory = excluded.memory, disk = excluded.disk
    WHERE host = excluded.host AND retired = 0 AND (cpus <> excluded.cpus OR memory <> excluded.memory OR disk <> excluded.disk)`)
    .run(vm.id, host, vm.cpus, vm.memory, vm.disk);
}

export function backupMetadata(id: string): BackupMetadata {
  const row = store().prepare(`SELECT id, host, name, instructions, choices, cpus, memory, disk
    FROM agents JOIN machines USING (id) WHERE id = ? AND retired = 0`).get(id);
  if (!row) throw new Error('Unknown agent VM');
  return { version: 1, created: new Date().toISOString(), ...row } as BackupMetadata;
}

export function restoreAgent(data: BackupMetadata) {
  const db = store();
  db.exec('BEGIN IMMEDIATE');
  try {
    rememberMachine(data.host, data);
    db.prepare('UPDATE machines SET retired = 0, cpus = ?, memory = ?, disk = ? WHERE id = ? AND host = ?')
      .run(data.cpus, data.memory, data.disk, data.id, data.host);
    db.prepare(`INSERT INTO agents (id, name, instructions, choices) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, instructions = excluded.instructions, choices = excluded.choices`)
      .run(data.id, data.name, data.instructions, data.choices);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  catalogs.delete(data.id);
}

export function retireAgent(id: string) {
  const db = store();
  db.exec('BEGIN IMMEDIATE');
  try {
    // Never reassign a deleted VM's ID to a runner with different access rights.
    db.prepare('UPDATE machines SET retired = 1 WHERE id = ?').run(id);
    db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    db.prepare('DELETE FROM provisioning WHERE id = ?').run(id);
    db.prepare('DELETE FROM backup_schedules WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  catalogs.delete(id);
}

type ProvisionJob = { id: string; host: string; name: string; status: 'creating' | 'connecting' | 'ready' | 'failed'; source?: string | null };

// Keep only the most recent request for each host across web service restarts.
export function provisionJobs() {
  return store().prepare('SELECT * FROM provisioning').all() as ProvisionJob[];
}

export function saveProvisionJob(job: ProvisionJob) {
  store().prepare(`INSERT INTO provisioning (host, id, name, status, source) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(host) DO UPDATE SET id = excluded.id, name = excluded.name, status = excluded.status, source = excluded.source`)
    .run(job.host, job.id, job.name, job.status, job.source ?? null);
}

export function registerAgent(id: string, requestedName?: string): void {
  const db = store();
  if (db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id)) return;
  const names = new Set(db.prepare('SELECT name FROM agents').all().map(row => slugFor(row.name as string)));
  let name: string;
  if (requestedName !== undefined) {
    name = requestedName.trim();
    if (names.has(checkedSlug(name))) throw new Error('That agent URL is already in use');
  } else {
    const title = id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
    name = title;
    for (let i = 2; names.has(slugFor(name)); i++) name = `${title} ${i}`;
  }
  const source = db.prepare('SELECT source FROM provisioning WHERE id = ?').get(id)?.source;
  const config = typeof source === 'string' ? db.prepare('SELECT instructions, choices FROM agents WHERE id = ?').get(source)
    : { instructions: '', choices: '{}' };
  if (!config) throw new Error('Unknown source agent');
  db.prepare('INSERT INTO agents (id, name, instructions, choices) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
    .run(id, name, config.instructions, config.choices);
}

export function settings(): Settings {
  const db = store();
  return {
    system,
    global: db.prepare('SELECT instructions FROM global_settings WHERE id = 1').get()!.instructions as string,
    agents: db.prepare('SELECT id, name, instructions, choices FROM agents ORDER BY id').all().map(({ choices, ...agent }) => ({
      ...agent, ...JSON.parse(choices as string), catalog: catalogs.get(agent.id as string),
    })),
  };
}

export function updateSettings(body: unknown): Settings {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid settings update');
  const { scope, id, instructions, name } = body as Record<string, unknown>;
  if (typeof instructions !== 'string') throw new Error('Instructions must be text');

  if (scope === 'global') {
    store().prepare('UPDATE global_settings SET instructions = ? WHERE id = 1').run(instructions);
  } else if (scope === 'agent' && typeof id === 'string' && typeof name === 'string') {
    const title = name.trim();
    const slug = checkedSlug(title);
    const pending = provisionJobs().filter(job => job.status === 'creating' || job.status === 'connecting');
    if ([...settings().agents, ...pending].some(agent => agent.id !== id && slugFor(agent.name) === slug)) throw new Error('That agent URL is already in use');
    const db = store();
    let choices = null;
    const updateText = 'orchestrator' in body && 'worker' in body;
    const updateImage = 'image' in body;
    if (updateText || updateImage) {
      const catalog = catalogs.get(id);
      if (!catalog && (updateText || body.image !== null)) throw new Error('Reconnect the runner before changing models');
      const row = db.prepare('SELECT choices FROM agents WHERE id = ?').get(id);
      if (!row) throw new Error('Unknown agent');
      const next = JSON.parse(row.choices as string) as Pick<Settings['agents'][number], 'orchestrator' | 'worker' | 'image'>;
      if (updateText) {
        next.orchestrator = choice(body.orchestrator, catalog!);
        next.worker = choice(body.worker, catalog!, next.orchestrator);
      }
      if (updateImage) next.image = body.image === null ? undefined : imageChoice(body.image, catalog!);
      choices = JSON.stringify(next);
    }
    const result = db.prepare('UPDATE agents SET name = ?, instructions = ?, choices = coalesce(?, choices) WHERE id = ?')
      .run(title, instructions, choices, id);
    if (!result.changes) throw new Error('Unknown agent');
  } else {
    throw new Error('Invalid settings update');
  }
  return settings();
}
