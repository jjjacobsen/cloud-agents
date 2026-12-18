import { chmodSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Settings } from '../../packages/protocol/index.ts';

const system = readFileSync(new URL('../../packages/protocol/system.md', import.meta.url), 'utf8').trim();
let database: DatabaseSync | undefined;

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
  return database = db;
}

export function registerAgent(id: string): void {
  const name = id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
  store().prepare("INSERT INTO agents VALUES (?, ?, 'coding', '') ON CONFLICT(id) DO NOTHING").run(id, name);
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
    agents: db.prepare('SELECT id, name, profile, instructions FROM agents ORDER BY id').all() as Settings['agents'],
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
    if (!title) throw new Error('Agent name is required');
    const db = store();
    if (!db.prepare('SELECT 1 FROM profiles WHERE id = ?').get(profile)) throw new Error('Unknown profile');
    const result = db.prepare('UPDATE agents SET name = ?, profile = ?, instructions = ? WHERE id = ?')
      .run(title, profile, instructions, id);
    if (!result.changes) throw new Error('Unknown agent');
  } else {
    throw new Error('Invalid settings update');
  }
  return settings();
}
