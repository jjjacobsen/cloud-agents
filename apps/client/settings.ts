import { chmodSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { BackupMetadata } from './backups.ts';
import { isBrokerProvider, type AgentGroup, type AgentLayout, type Settings, type ModelCatalog, type ModelChoice } from '../../packages/protocol/index.ts';
import type { HostPlatform, VmSize } from '../../packages/protocol/provisioning.ts';

const system = readFileSync(new URL('../../packages/protocol/system.md', import.meta.url), 'utf8').trim();
let database: DatabaseSync | undefined;
const catalogs = new Map<string, ModelCatalog>();

export function setCatalog(id: string, catalog?: ModelCatalog) {
  if (!catalog) {
    catalogs.delete(id);
    return;
  }
  const { provider, defaultModel, models, providers, imageModels, classifierModels } = catalog;
  const shared = isBrokerProvider(provider);
  catalogs.set(id, {
    provider: shared ? provider : '', defaultModel: shared ? defaultModel : '',
    models: models.filter(model => isBrokerProvider(model.provider)).map(({ provider, id, levels, contextWindow }) => ({ provider, id, levels, contextWindow })),
    providers: providers.filter(provider => isBrokerProvider(provider.id)).map(({ id, name, connected }) => ({ id, name, connected })),
    imageModels: imageModels?.filter(model => isBrokerProvider(model.provider)).map(({ provider, modelId }) => ({ provider, modelId })),
    classifierModels: classifierModels?.filter(model => isBrokerProvider(model.provider)).map(({ provider, modelId }) => ({ provider, modelId })),
  });
  return catalogs.get(id);
}

export function slugFor(name: string) {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
}

function checkedName(name: unknown, label: string) {
  const title = typeof name === 'string' ? name.trim() : '';
  if (title.length > 64 || !slugFor(title)) throw new Error(`${label} must have letters or numbers and at most 64 characters`);
  return title;
}

function shortName(name: string, group?: AgentGroup) {
  const prefix = group && `${group.name} - `;
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function qualifiedName(name: string, group?: AgentGroup) {
  return group ? `${group.name} - ${name}` : name;
}

function groupFor(id: string, layout: AgentLayout | undefined) {
  return layout?.find((item): item is AgentGroup => typeof item !== 'string' && item.agents.includes(id));
}

type NamedAgent = { id: string; name: string };
const restoring = new Map<string, string>();

export function reserveRestoreName(id: string, name?: string) {
  if (name === undefined) restoring.delete(id);
  else restoring.set(id, name);
}

function namedAgents() {
  return store().prepare('SELECT id, name FROM agents ORDER BY id').all() as NamedAgent[];
}

function pendingAgents() {
  return provisionJobs().filter(job => job.status === 'creating' || job.status === 'connecting');
}

function reservedNames() {
  return [...pendingAgents(), ...Array.from(restoring, ([id, name]) => ({ id, name }))];
}

function nameConflict(name: string, candidates: NamedAgent[]) {
  const slug = slugFor(name);
  const conflict = candidates.find(agent => slugFor(agent.name) === slug);
  if (conflict) return name.toLowerCase() === conflict.name.toLowerCase()
    ? `The agent name “${name}” is already in use`
    : `“${name}” and “${conflict.name}” use the same agent URL (/c/${encodeURIComponent(slug)})`;
}

export function agentNameConflict(name: string, id?: string) {
  return nameConflict(name, [...namedAgents(), ...reservedNames()].filter(agent => agent.id !== id));
}

export function newAgentName(name: unknown, groupId: unknown) {
  const short = checkedName(name, 'Agent name');
  if (groupId === undefined || groupId === '') return short;
  const group = agentLayout()?.find((item): item is AgentGroup => typeof item !== 'string' && item.id === groupId);
  if (!group) throw new Error('Choose an existing group');
  return qualifiedName(short, group);
}

function choice(value: unknown, catalog: ModelCatalog, parent?: ModelChoice): ModelChoice | undefined {
  if (value == null) return;
  const { provider, modelId, thinking } = value as ModelChoice;
  const inherit = parent && modelId === '' && provider === '';
  const selected = inherit ? parent : { provider, modelId };
  const model = isBrokerProvider(selected.provider) && catalog.models.find(entry => entry.id === selected.modelId && entry.provider === selected.provider);
  if (!model || (thinking !== '' && !model.levels.includes(thinking))) throw new Error('Unsupported model or thinking level');
  return { provider, modelId, thinking };
}

function optionalChoice(value: unknown, catalog: ModelCatalog, role: 'image' | 'classifier') {
  if (value === null) return;
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 ||
    !('provider' in value) || !isBrokerProvider(value.provider) ||
    !('modelId' in value) || typeof value.modelId !== 'string' || !value.modelId ||
    !catalog[`${role}Models`]?.some(model => model.provider === value.provider && model.modelId === value.modelId)) {
    throw new Error(`Unsupported ${role} model`);
  }
  return { provider: value.provider, modelId: value.modelId };
}

type ModelChoices = Pick<Settings['agents'][number], 'orchestrator' | 'worker' | 'image' | 'classifier'>;
const modelRoles = ['orchestrator', 'worker', 'image', 'classifier'] as const;

function sharedChoices(choices: string): ModelChoices {
  const { orchestrator, worker, image, classifier }: ModelChoices = JSON.parse(choices);
  const shared: ModelChoices = {};
  for (const [role, selected] of [['orchestrator', orchestrator], ['worker', worker]] as const) {
    if (!selected) continue;
    const { provider = '', modelId, thinking } = selected;
    if (isBrokerProvider(provider) || (role === 'worker' && provider === '' && modelId === '')) {
      shared[role] = { provider, modelId, thinking };
    }
  }
  for (const [role, selected] of [['image', image], ['classifier', classifier]] as const) {
    if (selected && isBrokerProvider(selected.provider)) {
      shared[role] = { provider: selected.provider, modelId: selected.modelId };
    }
  }
  return shared;
}

export function sharedChoicesJson(choices: string) {
  return JSON.stringify(sharedChoices(choices));
}

function filterStoredChoices(db: DatabaseSync) {
  const update = db.prepare('UPDATE agents SET choices = ? WHERE id = ?');
  for (const { id, choices } of db.prepare('SELECT id, choices FROM agents').all()) {
    const shared = sharedChoicesJson(choices as string);
    if (shared !== choices) update.run(shared, id);
  }
}

function updateChoices(id: string, current: string, update: Record<string, unknown>): string | null {
  const updateText = 'orchestrator' in update && 'worker' in update;
  const optionalRoles = (['image', 'classifier'] as const).filter(role => role in update);
  if (!updateText && !optionalRoles.length) return null;
  const catalog = catalogs.get(id);
  if (!catalog && (updateText || optionalRoles.some(role => update[role] !== null))) throw new Error('Reconnect the runner before changing models');
  const next = sharedChoices(current);
  if (updateText) {
    next.orchestrator = choice(update.orchestrator, catalog!);
    next.worker = choice(update.worker, catalog!, next.orchestrator);
  }
  for (const role of optionalRoles) next[role] = optionalChoice(update[role], catalog!, role);
  return JSON.stringify(next);
}

function modelSettings({ id, name, choices }: NamedAgent & { choices: string }) {
  return { id, name, ...sharedChoices(choices), catalog: catalogs.get(id) };
}

export function agentModels(visible: (id: string) => boolean) {
  const rows = store().prepare('SELECT id, name, choices FROM agents ORDER BY id').all() as (NamedAgent & { choices: string })[];
  return { agents: rows.filter(({ id }) => visible(id)).map(modelSettings) };
}

export function updateAgentModels(id: string, update: Record<string, unknown>) {
  if (Object.keys(update).some(key => !modelRoles.some(role => role === key)) ||
      ('orchestrator' in update) !== ('worker' in update)) throw new Error('Invalid model settings update');
  const db = store();
  const row = db.prepare('SELECT id, name, choices FROM agents WHERE id = ?').get(id) as (NamedAgent & { choices: string }) | undefined;
  if (!row) throw new Error('Unknown agent');
  const choices = updateChoices(id, row.choices, update);
  if (choices === null) throw new Error('No model choices to save');
  db.prepare('UPDATE agents SET choices = ? WHERE id = ?').run(choices, id);
  return modelSettings({ ...row, choices });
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
        retired INTEGER NOT NULL DEFAULT 0, kind TEXT NOT NULL DEFAULT 'lima'
      );
      CREATE TABLE IF NOT EXISTS provisioning (
        host TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, source TEXT, group_id TEXT, storage TEXT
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
      CREATE TABLE IF NOT EXISTS agent_layout (
        id INTEGER PRIMARY KEY CHECK (id = 1), layout TEXT NOT NULL
      );
      INSERT INTO global_settings VALUES (1, '') ON CONFLICT(id) DO NOTHING;
    `);
    if (!db.prepare('PRAGMA table_info(machines)').all().some(row => row.name === 'kind')) {
      db.exec("ALTER TABLE machines ADD COLUMN kind TEXT NOT NULL DEFAULT 'lima'");
    }
    const jobColumns = db.prepare('PRAGMA table_info(provisioning)').all();
    if (!jobColumns.some(row => row.name === 'storage')) {
      db.exec('ALTER TABLE provisioning ADD COLUMN storage TEXT');
    }
    if (!jobColumns.some(row => row.name === 'source')) {
      db.exec('ALTER TABLE provisioning ADD COLUMN source TEXT');
    }
    if (!jobColumns.some(row => row.name === 'group_id')) {
      db.exec('ALTER TABLE provisioning ADD COLUMN group_id TEXT');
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
    filterStoredChoices(db);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }
  return database = db;
}

export { store as settingsStore };

export function agentLayout(): AgentLayout | undefined {
  const row = store().prepare('SELECT layout FROM agent_layout WHERE id = 1').get();
  if (row) return JSON.parse(row.layout as string);
}

function writeLayout(layout: AgentLayout) {
  store().prepare('INSERT INTO agent_layout VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET layout = excluded.layout').run(JSON.stringify(layout));
}

export function saveAgentLayout(body: Record<string, unknown>) {
  const { layout, names } = body;
  if (!Array.isArray(layout) || !names || typeof names !== 'object' || Array.isArray(names)) throw new Error('Invalid agent groups');
  const current = namedAgents();
  const previous = agentLayout();
  if (JSON.stringify(body.previous) !== JSON.stringify(previous)) throw new Error('Groups changed on another device. Reopen the organizer before saving');
  const requestedNames = new Map(Object.entries(names));
  const ids = new Set(current.map(agent => agent.id));
  const groupIds = new Set<string>();
  const groupNames = new Set<string>();
  const assigned = new Set<string>();
  const next: AgentLayout = [];
  function assign(id: unknown) {
    if (typeof id !== 'string' || !ids.has(id)) throw new Error('An agent no longer exists. Remove it from the group and save again');
    if (assigned.has(id)) throw new Error('Each agent can only appear once');
    assigned.add(id);
    return id;
  }
  for (const item of layout) {
    if (typeof item === 'string') {
      next.push(assign(item));
    } else {
      if (!item || typeof item.id !== 'string' || !/^[\w-]{1,64}$/.test(item.id) || !Array.isArray(item.agents) || groupIds.has(item.id)) {
        throw new Error('Invalid group');
      }
      const name = checkedName(item.name, 'Group name');
      const slug = slugFor(name);
      if (slug === 'ungrouped') throw new Error('“Ungrouped” is reserved');
      if (groupNames.has(slug)) throw new Error(`The group name “${name}” conflicts with another group name`);
      groupIds.add(item.id);
      groupNames.add(slug);
      next.push({ id: item.id, name, agents: item.agents.map(assign) });
    }
  }
  const nextGroups = next.filter((item): item is AgentGroup => typeof item !== 'string');
  for (const pending of pendingAgents()) {
    if (!pending.group_id) continue;
    const group = nextGroups.find(item => item.id === pending.group_id);
    const oldGroup = previous?.find(item => typeof item !== 'string' && item.id === pending.group_id);
    if (!group || typeof oldGroup !== 'object' || group.name !== oldGroup.name) {
      throw new Error(`Wait for “${pending.name}” to finish creating before renaming or deleting its group`);
    }
  }
  for (const id of ids) {
    if (assigned.has(id)) continue;
    const group = nextGroups.find(item => item.id === groupFor(id, previous)?.id);
    if (group) group.agents.push(id);
    else next.push(id);
  }
  const reserved = reservedNames();
  const updates: NamedAgent[] = [];
  for (const agent of current) {
    const group = groupFor(agent.id, next);
    const oldGroup = groupFor(agent.id, previous);
    const short = requestedNames.has(agent.id) ? requestedNames.get(agent.id) : shortName(agent.name, oldGroup);
    // A restored archive can have a qualified name even if its group no longer exists.
    const name = !group && !oldGroup && short === agent.name ? agent.name
      : qualifiedName(checkedName(short, `Name for “${agent.name}”`), group);
    const conflict = nameConflict(name, [...updates, ...reserved].filter(item => item.id !== agent.id));
    if (conflict) {
      const other = updates.find(entry => slugFor(entry.name) === slugFor(name));
      const original = current.find(entry => entry.id === other?.id);
      throw new Error(original ? `“${original.name}” and “${agent.name}” conflict. ${conflict}` : conflict);
    }
    updates.push({ id: agent.id, name });
  }
  const db = store();
  db.exec('BEGIN IMMEDIATE');
  try {
    const rename = db.prepare('UPDATE agents SET name = ? WHERE id = ? AND name <> ?');
    for (const { id, name } of updates) rename.run(name, id, name);
    writeLayout(next);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return next;
}

type Machine = VmSize & { id: string; host: string; retired: number; kind: HostPlatform['kind'] };

export function machineRecord(id: string) {
  return store().prepare('SELECT * FROM machines WHERE id = ?').get(id) as Machine | undefined;
}

export function rememberMachine(host: string, vm: VmSize & { id: string }, kind: Machine['kind'] = 'lima') {
  store().prepare(`INSERT INTO machines (id, host, cpus, memory, disk, kind) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET cpus = excluded.cpus, memory = excluded.memory, disk = excluded.disk
    WHERE host = excluded.host AND kind = excluded.kind AND retired = 0
      AND (cpus <> excluded.cpus OR memory <> excluded.memory OR disk <> excluded.disk)`)
    .run(vm.id, host, vm.cpus, vm.memory, vm.disk, kind);
}

export function hasManagedProxmox() {
  return Boolean(store().prepare(`SELECT 1 FROM machines JOIN agents USING (id) WHERE retired = 0 AND kind = 'proxmox' LIMIT 1`).get());
}

export function managedMachines() {
  return store().prepare('SELECT * FROM machines WHERE retired = 0 ORDER BY host, id').all() as Machine[];
}

export function backupMetadata(id: string, installation = false): BackupMetadata {
  const row = store().prepare(`SELECT m.id, m.host, coalesce(a.name, p.name, m.id) AS name,
      coalesce(a.instructions, '') AS instructions, coalesce(a.choices, '{}') AS choices, m.cpus, m.memory, m.disk
    FROM machines m LEFT JOIN agents a ON a.id = m.id LEFT JOIN provisioning p ON p.id = m.id
    WHERE m.id = ? AND m.retired = 0 AND (? OR a.id IS NOT NULL)`).get(id, Number(installation));
  if (!row) throw new Error('Unknown agent VM');
  return { version: 1, created: new Date().toISOString(), ...row, choices: sharedChoicesJson(row.choices as string) } as BackupMetadata;
}

export function restoreAgent(data: BackupMetadata) {
  const db = store();
  db.exec('BEGIN IMMEDIATE');
  try {
    const kind = data.kind ?? 'lima';
    rememberMachine(data.host, data, kind);
    db.prepare('UPDATE machines SET retired = 0, cpus = ?, memory = ?, disk = ? WHERE id = ? AND host = ? AND kind = ?')
      .run(data.cpus, data.memory, data.disk, data.id, data.host, kind);
    db.prepare(`INSERT INTO agents (id, name, instructions, choices) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET instructions = excluded.instructions, choices = excluded.choices`)
      .run(data.id, data.name, data.instructions, sharedChoicesJson(data.choices));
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
    const layout = agentLayout();
    if (layout) {
      writeLayout(layout.filter(item => item !== id).map(item => typeof item === 'string' ? item : {
        ...item, agents: item.agents.filter(agent => agent !== id),
      }));
    }
    db.prepare('DELETE FROM provisioning WHERE id = ?').run(id);
    db.prepare('DELETE FROM backup_schedules WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  catalogs.delete(id);
}

type ProvisionJob = { id: string; host: string; name: string; status: 'creating' | 'connecting' | 'ready' | 'failed'; source?: string | null; group_id?: string | null; storage?: string | null };

// Keep only the most recent request for each host across web service restarts.
export function provisionJobs() {
  return store().prepare('SELECT * FROM provisioning').all() as ProvisionJob[];
}

export function saveProvisionJob(job: ProvisionJob) {
  store().prepare(`INSERT INTO provisioning (host, id, name, status, source, group_id, storage) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(host) DO UPDATE SET id = excluded.id, name = excluded.name, status = excluded.status, source = excluded.source, group_id = excluded.group_id, storage = excluded.storage`)
    .run(job.host, job.id, job.name, job.status, job.source ?? null, job.group_id ?? null, job.storage ?? null);
}

export function registerAgent(id: string, job?: ProvisionJob): void {
  const db = store();
  if (db.prepare('SELECT 1 FROM agents WHERE id = ?').get(id)) return;
  const names = [...namedAgents(), ...reservedNames()].filter(agent => agent.id !== id);
  const layout = agentLayout();
  const group = job && layout?.find((item): item is AgentGroup => typeof item !== 'string' && item.id === job.group_id && job.name.startsWith(`${item.name} - `));
  const title = job?.name ?? id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
  let name = title;
  for (let i = 2; nameConflict(name, names); i++) {
    const suffix = ` ${i}`;
    const short = shortName(title, group);
    name = qualifiedName(short.slice(0, 64 - suffix.length) + suffix, group);
  }
  const config = job?.source ? db.prepare('SELECT instructions, choices FROM agents WHERE id = ?').get(job.source)
    : { instructions: '', choices: '{}' };
  if (!config) throw new Error('Unknown source agent');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('INSERT INTO agents (id, name, instructions, choices) VALUES (?, ?, ?, ?)')
      .run(id, name, config.instructions, sharedChoicesJson(config.choices as string));
    if (group && layout) {
      group.agents.push(id);
      writeLayout(layout);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function settings(): Settings {
  const db = store();
  return {
    system,
    global: db.prepare('SELECT instructions FROM global_settings WHERE id = 1').get()!.instructions as string,
    agents: (db.prepare('SELECT id, name, instructions, choices FROM agents ORDER BY id').all() as (AgentInstructions & { choices: string })[]).map(({ choices, ...agent }) => ({
      ...agent, ...sharedChoices(choices), catalog: catalogs.get(agent.id),
    })),
  };
}

function instructionsText(value: unknown) {
  if (typeof value !== 'string') throw new Error('Instructions must be text');
  return value;
}

type AgentInstructions = NamedAgent & { instructions: string };

export function agentInstructions(visible: (id: string) => boolean) {
  const agents = store().prepare('SELECT id, name, instructions FROM agents ORDER BY id').all() as AgentInstructions[];
  return { agents: agents.filter(agent => visible(agent.id)) };
}

export function updateAgentInstructions(id: string, mode: unknown, value: unknown) {
  if (mode !== 'append' && mode !== 'replace') throw new Error('Use append or replace');
  const text = instructionsText(value);
  if (mode === 'append' && !text.trim()) throw new Error('Enter instructions to append');
  const db = store();
  const row = db.prepare('SELECT id, name, instructions FROM agents WHERE id = ?').get(id) as AgentInstructions | undefined;
  if (!row) throw new Error('Unknown agent');
  const next = mode === 'append' && row.instructions ? `${row.instructions}\n\n${text}` : text;
  if (Buffer.byteLength(next) > 128 * 1024) throw new Error('Use no more than 128 KiB of agent instructions');
  db.prepare('UPDATE agents SET instructions = ? WHERE id = ?').run(next, id);
  return { ...row, instructions: next };
}

export function updateSettings(body: unknown): Settings {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid settings update');
  const update = body as Record<string, unknown>;
  const { scope, id, instructions, name } = update;

  if (scope === 'global') {
    store().prepare('UPDATE global_settings SET instructions = ? WHERE id = 1').run(instructionsText(instructions));
  } else if (scope === 'agent' && typeof id === 'string' && (name === undefined || typeof name === 'string')) {
    const text = instructions === undefined ? null : instructionsText(instructions);
    const db = store();
    const current = db.prepare('SELECT name, choices FROM agents WHERE id = ?').get(id);
    if (!current) throw new Error('Unknown agent');
    let title = current.name as string;
    if (name !== undefined && name.trim() !== title) {
      const group = groupFor(id, agentLayout());
      title = qualifiedName(checkedName(shortName(name.trim(), group), 'Agent name'), group);
      const conflict = agentNameConflict(title, id);
      if (conflict) throw new Error(conflict);
    }
    const choices = updateChoices(id, current.choices as string, update);
    db.prepare('UPDATE agents SET name = ?, instructions = coalesce(?, instructions), choices = coalesce(?, choices) WHERE id = ?')
      .run(title, text, choices, id);
  } else {
    throw new Error('Invalid settings update');
  }
  return settings();
}
