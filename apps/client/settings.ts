import { chmodSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Settings, ModelCatalog, ModelChoice } from '../../packages/protocol/index.ts';

const system = readFileSync(new URL('../../packages/protocol/system.md', import.meta.url), 'utf8').trim();
let database: DatabaseSync | undefined;
export const catalogs = new Map<string, ModelCatalog>();

export function slugFor(name: string) {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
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

function store() {
  if (database) return database;
  const dir = join(homedir(), '.local', 'state', 'cloud-agents-client');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'settings.sqlite');
  closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path, { timeout: 1000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS global_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), instructions TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, coding INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, profile TEXT NOT NULL REFERENCES profiles(id), instructions TEXT NOT NULL
    );
    INSERT INTO global_settings VALUES (1, '') ON CONFLICT(id) DO NOTHING;
    INSERT INTO profiles VALUES ('general', 'General', '', 0), ('coding', 'Coding', '', 1) ON CONFLICT(id) DO NOTHING;
  `);
  if (!db.prepare('PRAGMA table_info(agents)').all().some(row => row.name === 'choices')) {
    db.exec(`ALTER TABLE agents ADD COLUMN choices TEXT NOT NULL DEFAULT '{}'`);
  }
  return database = db;
}

export function registerAgent(id: string): void {
  const names = new Set(settings().agents.map(agent => slugFor(agent.name)));
  const title = id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
  let name = title;
  for (let i = 2; names.has(slugFor(name)); i++) name = `${title} ${i}`;
  store().prepare("INSERT INTO agents (id, name, profile, instructions) VALUES (?, ?, 'coding', '') ON CONFLICT(id) DO NOTHING").run(id, name);
}

export function settings(): Settings {
  const db = store();
  return {
    system,
    global: db.prepare('SELECT instructions FROM global_settings WHERE id = 1').get()!.instructions as string,
    profiles: db.prepare('SELECT id, name, instructions, coding FROM profiles ORDER BY coding, id').all().map(row => ({
      id: row.id as string,
      name: row.name as string,
      instructions: row.instructions as string,
      coding: row.coding === 1,
    })),
    agents: db.prepare('SELECT * FROM agents ORDER BY id').all().map(({ choices, ...agent }) => ({
      ...agent, ...JSON.parse(choices as string), catalog: catalogs.get(agent.id as string),
    })),
  };
}

export function updateSettings(body: unknown): Settings {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid settings update');
  const { scope, id, instructions, name, profile } = body as Record<string, unknown>;
  if (typeof instructions !== 'string') throw new Error('Instructions must be text');

  if (scope === 'global') {
    store().prepare('UPDATE global_settings SET instructions = ? WHERE id = 1').run(instructions);
  } else if (scope === 'profile' && typeof id === 'string') {
    const result = store().prepare('UPDATE profiles SET instructions = ? WHERE id = ?').run(instructions, id);
    if (!result.changes) throw new Error('Unknown profile');
  } else if (scope === 'agent' && typeof id === 'string' && typeof name === 'string' && typeof profile === 'string') {
    const title = name.trim();
    const slug = slugFor(title);
    if (!slug || title.length > 64) throw new Error('Use a name with letters or numbers and at most 64 characters');
    if (settings().agents.some(agent => agent.id !== id && slugFor(agent.name) === slug)) throw new Error('That agent URL is already in use');
    const db = store();
    if (!db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(profile)) throw new Error('Unknown profile');
    let choices = null;
    if ('orchestrator' in body && 'worker' in body) {
      const catalog = catalogs.get(id);
      if (!catalog) throw new Error('Reconnect the runner before changing models');
      const orchestrator = choice(body.orchestrator, catalog);
      choices = JSON.stringify({ orchestrator, worker: choice(body.worker, catalog, orchestrator) });
    }
    const result = db.prepare('UPDATE agents SET name = ?, profile = ?, instructions = ?, choices = coalesce(?, choices) WHERE id = ?')
      .run(title, profile, instructions, choices, id);
    if (!result.changes) throw new Error('Unknown agent');
  } else {
    throw new Error('Invalid settings update');
  }
  return settings();
}
