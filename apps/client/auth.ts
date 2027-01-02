import { brokerRequest, recheckBroker } from './broker.ts';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { downloadVoice, prepareVoice, transcribe, voiceState } from './voice.ts';
import type { McpRequest, McpResult } from '../../packages/protocol/mcp.ts';
import { manualThreadSource } from '../../packages/protocol/index.ts';
import type { WebAppRequest, WebAppResult, FeedbackRequest, FeedbackResult, AutomationThread, HistoryPage, WorkspaceInfo, WorkspaceRequest } from '../../packages/protocol/index.ts';
import { isSkillAction, type SkillRequest, type SkillResult } from '../../packages/protocol/skills.ts';
import type { EnvironmentRequest, EnvironmentResult, Picture } from '../../packages/protocol/media.ts';
import { backupUploadActive, deleteBackup } from './backups.ts';
import { storageError, updateBackupStorage } from './backup-storage.ts';
import { backupScheduleStatus, canScheduleBackup, installationScheduleId, saveBackupSchedule } from './backup-schedule.ts';
import { installationBackupStatus, queueInstallationBackup } from './installation-backups.ts';
import { automationList, hasAutomation, manageAutomation } from './automations.ts';
import { allowInvite } from './access-group.ts';
import { streamAppVideo } from './app-video.ts';
import { accessIdentity, cloudflare } from './cloudflare.ts';
import { systemStatus } from './system.ts';
import { backupStatus, createAgent, installationBackupActive, installationBackupBlock, managing, memberGrantAvailable, provisioning, restoreBackup, vmBackupBlock } from './provisioning.ts';
import { agentInstructions, agentModels, managedMachines, saveAgentLayout, settings, updateAgentInstructions, updateAgentModels, updateSettings } from './settings.ts';

const publicOrigin = cloudflare && `https://${cloudflare.hostname}`;

export type Device = { email?: string; id: string; person: string; name: string; admin: boolean; agents: string[]; lastActive: number };
export type FeedbackSession = { signal: AbortSignal; device: string; authorized: () => boolean; progress: (stage: string) => void };
type InviteIssuer = Pick<Device, 'id' | 'person' | 'email'>;

const authDir = join(homedir(), '.local', 'state', 'cloud-agents-client');
const authPath = join(authDir, 'auth.sqlite');
const linkCodeLifetime = 300_000;
let database: DatabaseSync | undefined;

function store() {
  if (database) return database;
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  closeSync(openSync(authPath, 'a', 0o600));
  const db = new DatabaseSync(authPath, { timeout: 1000 });
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, admin INTEGER NOT NULL,
        agents TEXT NOT NULL, last_active INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE,
        email TEXT, person TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS invites (
        code_hash TEXT PRIMARY KEY, admin INTEGER NOT NULL, agents TEXT NOT NULL, expires INTEGER NOT NULL,
        email TEXT, issuer TEXT REFERENCES devices(id) ON DELETE CASCADE, issuer_person TEXT, issuer_email TEXT
      );
      CREATE TABLE IF NOT EXISTS people (person TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS person_links (
        person TEXT PRIMARY KEY, issuer TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS person_link_failures (
        device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, attempted INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS broker_people (person TEXT PRIMARY KEY);
    `);
    for (const table of ['devices', 'invites']) {
      if (!db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === 'email')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN email TEXT`);
      }
    }
    if (!db.prepare('PRAGMA table_info(invites)').all().some(column => column.name === 'issuer')) {
      db.exec(`
        ALTER TABLE invites ADD COLUMN issuer TEXT REFERENCES devices(id) ON DELETE CASCADE;
        ALTER TABLE invites ADD COLUMN issuer_person TEXT;
        ALTER TABLE invites ADD COLUMN issuer_email TEXT;
      `);
    }
    if (!db.prepare('PRAGMA table_info(devices)').all().some(column => column.name === 'person')) {
      db.exec('ALTER TABLE devices ADD COLUMN person TEXT; UPDATE devices SET person = id');
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS devices_person ON devices(person);
      INSERT OR IGNORE INTO people (person, name)
        SELECT person, name FROM devices WHERE rowid IN (SELECT MIN(rowid) FROM devices GROUP BY person);
    `);
  });
  return database = db;
}

function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function hash(secret: string) {
  return createHash('sha256').update(secret).digest('hex');
}

function toDevice(row: Record<string, SQLOutputValue>): Device {
  return {
    id: row.id as string,
    person: row.person as string,
    name: row.name as string,
    admin: row.admin === 1,
    agents: JSON.parse(row.agents as string),
    lastActive: row.last_active as number,
    email: row.email as string || undefined,
  };
}

export function chatAuthor(device: Device) {
  return store().prepare('SELECT name FROM people WHERE person = ?').get(device.person)!.name as string;
}

function profile(device: Device) {
  return device.admin && publicOrigin ? { ...device, publicOrigin } : device;
}

export function lookupDevice(id: string) {
  const row = store().prepare('SELECT id, person, name, admin, agents, last_active, email FROM devices WHERE id = ?').get(id);
  return row && toDevice(row);
}

export function identify(req: IncomingMessage): Device | undefined {
  const identity = accessIdentity(req);
  if (identity && identity.expires <= Date.now()) return;
  const token = req.headers.cookie?.match(/(?:^|;\s*)cloud_agents_device=([\w-]{43})(?=;|$)/)?.[1];
  if (!token) return;
  const row = store().prepare(`
    UPDATE devices SET last_active = ? WHERE token_hash = ? AND email IS ?
    RETURNING id, person, name, admin, agents, last_active, email
  `).get(Date.now(), hash(token), identity?.email ?? null);
  return row && toDevice(row);
}

export function removeAgentAccess(id: string) {
  const db = store();
  transaction(db, () => {
    for (const table of ['devices', 'invites']) {
      db.prepare(`UPDATE ${table} SET agents = (SELECT json_group_array(value) FROM json_each(agents) WHERE value <> ?)
        WHERE EXISTS (SELECT 1 FROM json_each(agents) WHERE value = ?)`).run(id, id);
    }
  });
}

export function allowed(device: Device, id: string): boolean {
  return device.admin || device.agents.includes(id);
}

function memberGrantError(agents: string[], existing: string[] = []) {
  const additions = agents.filter(id => !existing.includes(id));
  if (!additions.length) return;
  const names = new Map(settings().agents.map(({ id, name }) => [id, name]));
  for (const id of additions) {
    const name = names.get(id);
    if (!name) return 'Unknown agent';
    if (!memberGrantAvailable(id)) return `New member access to “${name}” requires a running Linux KVM VM with verified isolation`;
  }
}

function canInviteOwn(db: DatabaseSync, issuer: InviteIssuer, email: string | null) {
  return (!issuer.email || issuer.email === email)
    && db.prepare('SELECT 1 FROM devices WHERE id = ? AND person = ? AND email IS ? AND admin = 1')
      .get(issuer.id, issuer.person, issuer.email ?? null)
    && (!email || !db.prepare(`
      SELECT 1 FROM devices WHERE person = ? AND email <> ?
      UNION ALL SELECT 1 FROM invites WHERE issuer_person = ? AND email <> ? AND expires > ?
    `).get(issuer.person, email, issuer.person, email, Date.now()));
}

function invite(db: DatabaseSync, admin: boolean, agents: string[], email: string | null = null, issuer?: InviteIssuer) {
  const code = randomBytes(18).toString('base64url');
  const now = Date.now();
  const expires = now + 600_000;
  db.prepare('DELETE FROM invites WHERE expires <= ?').run(now);
  db.prepare(`INSERT INTO invites (code_hash, admin, agents, expires, email, issuer, issuer_person, issuer_email)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(hash(code), Number(admin), JSON.stringify(agents), expires, email, issuer?.id ?? null, issuer?.person ?? null, issuer?.email ?? null);
  return { code, expires };
}

function displayName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name && name.length <= 80) return name;
}

function pair(code: string, name: string, identity: ReturnType<typeof accessIdentity>) {
  const db = store();
  return transaction(db, () => {
    const lastActive = Date.now();
    if (identity && identity.expires <= lastActive) return;
    const email = identity?.email ?? null;
    const codeHash = hash(code);
    const grant = db.prepare(`SELECT admin, agents, email, issuer, issuer_person, issuer_email FROM invites
      WHERE code_hash = ? AND expires > ? AND email IS ?`).get(codeHash, lastActive, email);
    if (!grant) return;
    if (grant.issuer) {
      const issuer = { id: grant.issuer as string, person: grant.issuer_person as string, email: (grant.issuer_email as string | null) ?? undefined };
      if (grant.admin !== 1 || !canInviteOwn(db, issuer, email)) return;
    } else if (grant.admin !== 1) {
      const agents: string[] = JSON.parse(grant.agents as string);
      const error = !agents.length ? 'No agent access remains on this invite' : memberGrantError(agents);
      if (error) return error;
    }
    db.prepare('DELETE FROM invites WHERE code_hash = ?').run(codeHash);
    const id = randomUUID();
    const person = grant.issuer ? grant.issuer_person as string : randomUUID();
    const token = randomBytes(32).toString('base64url');
    if (!grant.issuer) db.prepare('INSERT INTO people (person, name) VALUES (?, ?)').run(person, name);
    db.prepare('INSERT INTO devices (id, person, name, admin, agents, last_active, token_hash, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, person, name, grant.admin, grant.agents, lastActive, hash(token), email);
    return { device: toDevice({ ...grant, id, person, name, last_active: lastActive }), token };
  });
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

export function fail(res: ServerResponse, status: number, error: string) {
  json(res, status, { error });
}

async function readBody(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  const path = req.url?.split('?', 1)[0];
  const limit = path?.startsWith('/api/skills/') ? 7 * 1024 * 1024
    : path === '/api/settings' || path === '/api/automations' || path === '/api/agent-groups' || path === '/api/instructions' ? 262_144 : 16_384;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      return fail(res, 413, 'Request body too large');
    }
    chunks.push(chunk);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  fail(res, 400, 'Expected a JSON object');
}

function people(device: Device) {
  const rows = store().prepare(`
    SELECT d.id, d.person, d.name, d.admin, d.agents, d.last_active, d.email, p.name AS display_name
    FROM devices d JOIN people p ON p.person = d.person
    WHERE ? OR d.person = ? ORDER BY d.person <> ?, d.rowid
  `).all(Number(device.admin), device.person, device.person);
  type UserDevice = Pick<Device, 'id' | 'name' | 'lastActive'> & Partial<Pick<Device, 'admin' | 'agents' | 'email'>>;
  const users = new Map<string, { id: string; name: string; devices: UserDevice[] }>();
  for (const row of rows) {
    const { id, person, name, lastActive, admin, agents, email } = toDevice(row);
    let user = users.get(person);
    if (!user) users.set(person, user = { id: person, name: row.display_name as string, devices: [] });
    user.devices.push(device.admin ? { id, name, lastActive, admin, agents, email } : { id, name, lastActive });
  }
  return { person: device.person, users: [...users.values()] };
}

async function peopleRequest(req: IncomingMessage, res: ServerResponse, device: Device | undefined) {
  if (!device) return fail(res, 401, 'Pair this device first');
  if (req.method === 'GET') return json(res, 200, people(device));
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return fail(res, 405, 'Method not allowed');
  }
  const body = await readBody(req, res);
  if (!body) return;
  const current = identify(req);
  if (!current) return fail(res, 401, 'Pair this device first');
  const db = store();
  if (body.action === 'rename') {
    if (body.person !== current.person) return fail(res, 403, 'Cannot rename another user');
    const name = displayName(body.name);
    if (!name) return fail(res, 400, 'Invalid display name');
    db.prepare('UPDATE people SET name = ? WHERE person = ?').run(name, current.person);
    return json(res, 200, { name });
  }
  if (body.action === 'issue') {
    const result = transaction(db, () => {
      const now = Date.now();
      const expires = now + linkCodeLifetime;
      db.prepare('DELETE FROM person_links WHERE expires <= ?').run(now);
      const active = db.prepare('SELECT 1 FROM person_links WHERE code_hash = ?');
      const save = db.prepare(`INSERT INTO person_links (person, issuer, code_hash, expires) VALUES (?, ?, ?, ?)
        ON CONFLICT(person) DO UPDATE SET issuer = excluded.issuer, code_hash = excluded.code_hash, expires = excluded.expires`);
      for (let attempt = 0; attempt < 32; attempt++) {
        const code = String(randomInt(10_000)).padStart(4, '0');
        const codeHash = hash(code);
        if (active.get(codeHash)) continue;
        save.run(current.person, current.id, codeHash, expires);
        return { code, expires };
      }
    });
    if (!result) return fail(res, 503, 'Could not create a link code. Try again');
    return json(res, 200, result);
  }
  if (body.action === 'link') {
    const { code } = body;
    if (typeof code !== 'string' || !/^\d{4}$/.test(code)) return fail(res, 400, 'Invalid link code');
    const error = transaction(db, () => {
      if (db.prepare('SELECT 1 FROM devices WHERE person = ? AND id <> ?').get(current.person, current.id) ||
          db.prepare('SELECT 1 FROM broker_people WHERE person = ?').get(current.person)) {
        return { status: 409, message: 'This device already has linked devices or owns provider connections' };
      }
      const now = Date.now();
      db.prepare('DELETE FROM person_link_failures WHERE attempted <= ?').run(now - linkCodeLifetime);
      const { count } = db.prepare('SELECT count(*) AS count FROM person_link_failures WHERE device = ?').get(current.id)!;
      if (Number(count) >= 5) return { status: 429, message: 'Too many link attempts. Try again later' };
      const link = db.prepare(`
        SELECT link.person FROM person_links AS link
        JOIN devices AS issuer ON issuer.id = link.issuer AND issuer.person = link.person
        WHERE link.code_hash = ? AND link.expires > ? AND issuer.email IS ? AND issuer.id <> ? AND issuer.admin = ?
      `).get(hash(code), now, current.email ?? null, current.id, Number(current.admin));
      if (!link || link.person === current.person) {
        db.prepare('INSERT INTO person_link_failures (device, attempted) VALUES (?, ?)').run(current.id, now);
        return { status: 409, message: 'Invalid or expired link code' };
      }
      db.prepare('UPDATE devices SET person = ? WHERE id = ?').run(link.person, current.id);
      db.prepare('DELETE FROM person_links WHERE person IN (?, ?)').run(link.person, current.person);
    });
    if (error) return fail(res, error.status, error.message);
    recheckBroker();
    return json(res, 200, people(lookupDevice(current.id)!));
  }
  if (body.action === 'unlink') {
    const { id } = body;
    if (typeof id !== 'string' || id === current.id) return fail(res, 400, 'Select another linked device');
    const error = transaction(db, () => {
      const row = db.prepare('SELECT name, email FROM devices WHERE id = ? AND person = ?').get(id, current.person);
      if (!row) return { status: 404, message: 'Linked device not found' };
      if (current.email && row.email === null) return { status: 403, message: 'Cannot unlink a private device from public access' };
      const person = randomUUID();
      db.prepare('UPDATE devices SET person = ? WHERE id = ?').run(person, id);
      db.prepare('INSERT INTO people (person, name) VALUES (?, ?)').run(person, row.name);
      db.prepare('DELETE FROM person_links WHERE person = ?').run(current.person);
    });
    if (error) return fail(res, error.status, error.message);
    recheckBroker();
    return json(res, 200, people(current));
  }
  return fail(res, 400, 'Invalid user action');
}

const slug = /^(?=[a-z0-9-]{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function voiceRequest(req: IncomingMessage, res: ServerResponse, device: Device | undefined) {
  if (!device) return fail(res, 401, 'Pair this device first');
  if (req.url === '/api/voice' && req.method === 'GET') return json(res, 200, { state: voiceState() });
  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  if (req.url === '/api/voice/prepare') {
    const state = voiceState();
    if (state === 'ready') void prepareVoice().catch(() => console.error('Could not preload the voice model'));
    return json(res, 200, { state });
  }
  if (req.url === '/api/voice/download') {
    if (!device.admin) return fail(res, 403, 'Admin access required');
    try {
      await downloadVoice();
      return json(res, 200, { state: voiceState() });
    } catch {
      return fail(res, 502, 'Could not download and verify the voice model');
    }
  }
  if (req.url !== '/api/voice/transcribe') return fail(res, 404, 'Not found');
  const mime = req.headers['content-type'] ?? '';
  const pcm = /^audio\/f32le;rate=(\d+)$/.exec(mime);
  const rate = pcm ? Number(pcm[1]) : undefined;
  if (rate !== undefined ? rate < 8000 || rate > 192000 : !/^audio\/(webm|mp4|ogg)(;|$)/i.test(mime)) {
    return fail(res, 415, 'Unsupported audio format');
  }
  if (voiceState() !== 'ready') return fail(res, 503, 'Set up the model in Settings → Voice');
  const controller = new AbortController();
  const { signal } = controller;
  const disconnect = () => controller.abort();
  res.once('close', disconnect);
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) {
        req.resume();
        return fail(res, 413, 'Recording exceeds 64 MiB');
      }
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    if (!identify(req)) return fail(res, 401, 'Pair this device first');
    const audio = Buffer.concat(chunks, size);
    chunks.length = 0;
    // Keep queued and active transcriptions open without returning partial text.
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    keepAlive = setInterval(() => res.write('\n'), 30_000);
    const text = await transcribe(audio, signal, rate);
    signal.throwIfAborted();
    if (!identify(req)) {
      if (!res.headersSent) res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Device access expired' }));
      return;
    }
    res.end(JSON.stringify({ text }));
  } catch {
    if (!signal.aborted) {
      if (!res.headersSent) res.statusCode = 422;
      res.end(JSON.stringify({ error: 'Could not transcribe this recording' }));
    }
  } finally {
    clearInterval(keepAlive);
    res.off('close', disconnect);
  }
}

export async function api(
  req: IncomingMessage, res: ServerResponse, device: Device | undefined, revoke: (id: string, grants?: string[]) => void, sync: () => void,
  resources: () => object,
  machine: (id: string, command?: Record<string, unknown>) => object | undefined,
  requestRunner: {
    (agent: string, payload: FeedbackRequest, session: FeedbackSession): Promise<FeedbackResult>;
    (agent: string, payload: { type: 'threads'; automation: string }): Promise<{ threads: AutomationThread[] } | { error: string }>;
    (agent: string, payload: { type: 'mcp'; request: McpRequest }): Promise<McpResult>;
    (agent: string, payload: { type: 'history'; before: number; tools?: number; thread?: string }): Promise<HistoryPage | { error: string }>;
    (agent: string, payload: { type: 'webApp'; request: WebAppRequest }): Promise<WebAppResult>;
    (agent: string, payload: { type: 'skills'; request: SkillRequest }): Promise<SkillResult>;
    (agent: string, payload: { type: 'workspace'; request: WorkspaceRequest }): Promise<WorkspaceInfo | { error: string }>;
    (agent: string, payload: { type: 'environment'; request: EnvironmentRequest }): Promise<EnvironmentResult>;
    (agent: string, payload: { type: 'image'; imageId: string }): Promise<{ picture?: Picture } | { error: string }>;
  },
): Promise<void> {
  const path = req.url?.split('?', 1)[0];
  if (path?.startsWith('/api/voice')) return voiceRequest(req, res, device);
  if (path === '/api/people') return peopleRequest(req, res, device);
  if (path === '/api/providers') {
    if (!device) return fail(res, 401, 'Pair this device first');
    if (req.method !== 'POST') return fail(res, 405, 'Use POST');
    const body = await readBody(req, res);
    if (!body) return;
    const current = identify(req);
    if (!current || device.person !== current.person) return fail(res, 403, 'Device access changed');
    const managed = new Set(managedMachines().map(vm => vm.id));
    const agents = settings().agents.filter(({ id }) => allowed(current, id) && managed.has(id)).map(({ id, name }) => ({ id, name }));
    const ids = agents.map(agent => agent.id);
    const result = await brokerRequest({ person: current.person, device: current.id, agents: ids }, body).catch(() => undefined);
    const after = identify(req);
    if (!after || after.person !== current.person || ids.some(id => !allowed(after, id))) return fail(res, 403, 'Device access changed');
    if (!result) return fail(res, 503, 'Credential broker unavailable');
    if (result.error) return fail(res, 400, result.error);
    return json(res, 200, { ...result, agents });
  }
  const app = path?.match(/^\/api\/apps\/([a-z0-9-]{1,32})(?:\/([a-z][a-z0-9-]{0,47}))?$/);
  if (app) {
    if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');
    if (!device) return fail(res, 401, 'Pair this device first');
    const [, agent, name] = app;
    if (!allowed(device, agent)) return fail(res, 403, 'Agent access required');
    const query = new URLSearchParams(req.url!.slice(app[0].length + 1));
    const target = query.get('path') ?? undefined;
    const kind = query.get('kind');
    if (kind !== null && kind !== 'html' && kind !== 'css' && kind !== 'mp4') return fail(res, 400, 'Invalid web app kind');
    if (kind !== null && (!name || !target?.startsWith('/') || target.startsWith('//'))) return fail(res, 400, 'Invalid web app path');
    const authorized = () => {
      const identity = accessIdentity(req);
      const current = lookupDevice(device.id);
      return current !== undefined && current.email === identity?.email && (!identity || identity.expires > Date.now()) && allowed(current, agent);
    };
    const request = (options: WebAppRequest) => requestRunner(agent, { type: 'webApp', request: { name, path: target, ...options } });
    if (kind === 'mp4') return streamAppVideo(device.id, res, req.headers.range, authorized, (start, end) => request({ kind, start, end }));
    const result = await request(kind === null ? {} : { kind });
    if (!authorized()) return fail(res, 403, 'Agent access required');
    return json(res, 200, result);
  }
  const modelAgent = path?.match(/^\/api\/models\/([a-z0-9-]{1,32})$/)?.[1];
  if (path === '/api/models' || modelAgent) {
    const method = modelAgent ? 'POST' : 'GET';
    if (req.method !== method) {
      res.setHeader('Allow', method);
      return fail(res, 405, 'Method not allowed');
    }
    if (!device) return fail(res, 401, 'Pair this device first');
    if (!modelAgent) return json(res, 200, agentModels(id => allowed(device, id)));
    if (!allowed(device, modelAgent)) return fail(res, 403, 'Agent access required');
    const body = await readBody(req, res);
    if (!body) return;
    const current = identify(req);
    if (!current || !allowed(current, modelAgent)) return fail(res, 403, 'Agent access required');
    if (installationBackupActive() || managing(modelAgent)) return fail(res, 409, 'VM operation in progress');
    let result;
    try {
      result = updateAgentModels(modelAgent, body);
    } catch (error) {
      if (error instanceof Error && !('code' in error)) return fail(res, 400, error.message);
      throw error;
    }
    sync();
    return json(res, 200, result);
  }
  const history = path?.match(/^\/api\/history\/([a-z0-9-]{1,32})\/([1-9]\d{0,15})$/);
  const image = path?.match(/^\/api\/images\/([a-z0-9-]{1,32})\/([a-f0-9]{64})$/);
  const feedback = path?.match(/^\/api\/feedback\/([a-z0-9-]{1,32})$/)?.[1];
  const mcp = path?.match(/^\/api\/mcp\/([a-z0-9-]{1,32})$/)?.[1];
  const threads = path?.match(/^\/api\/threads\/([a-z0-9-]{1,32})$/)?.[1];
  const skills = path?.match(/^\/api\/skills\/([a-z0-9-]{1,32})$/)?.[1];
  const env = path?.match(/^\/api\/environment\/([a-z0-9-]{1,32})$/)?.[1];
  const target = path?.match(/^\/api\/workspace\/([a-z0-9-]{1,32})$/)?.[1];
  const vm = path?.match(/^\/api\/machine\/([a-z0-9-]{1,32})$/)?.[1];
  const schedule = path === '/api/installation-backups/schedule' ? installationScheduleId : path?.match(/^\/api\/backup-schedule\/([a-z0-9-]{1,32})$/)?.[1];
  const installation = path === '/api/installation-backups';
  const automations = path === '/api/automations';
  const instructions = path === '/api/instructions';
  const renameDevice = path === '/api/devices/rename';
  const method = vm || schedule || installation || automations || instructions || path === '/api/backups' || path === '/api/settings' || path === '/api/provision' ? (req.method === 'POST' ? 'POST' : 'GET')
    : image || history || threads || path === '/api/resources' || path === '/api/me' || path === '/api/system' ? 'GET'
    : feedback || mcp || skills || env || target || renameDevice || path === '/api/backups/delete' || path === '/api/backups/storage' || path === '/api/pair' || path === '/api/invite' || path === '/api/revoke' || path === '/api/devices/grants' || path === '/api/qr' || path === '/api/agent-groups' ? 'POST' : undefined;
  if (!method) return fail(res, 404, 'Not found');
  if (req.method !== method) {
    res.setHeader('Allow', schedule || installation || automations || instructions ? 'GET, POST' : method);
    return fail(res, 405, 'Method not allowed');
  }
  if (path === '/api/me') return json(res, 200, device ? profile(device) : null);
  const resource = history ?? image;
  if (resource) {
    const [, agent, key] = resource;
    if (!device) return fail(res, 401, 'Pair this device first');
    if (!allowed(device, agent)) return fail(res, 403, 'Agent access required');
    const query = new URLSearchParams(req.url!.split('?')[1]);
    const tools = query.get('tools');
    const thread = query.get('thread') ?? undefined;
    if (thread !== undefined && !/^[a-f0-9-]{36}$/.test(thread)) return fail(res, 400, 'Invalid thread');
    if (history && tools !== null && (!/^[1-9]\d{0,15}$/.test(tools) || Number(tools) >= Number(key))) {
      return fail(res, 400, 'Invalid tool range');
    }
    const result = history
      ? await requestRunner(agent, { type: 'history', thread, before: Number(key), tools: tools === null ? undefined : Number(tools) })
      : await requestRunner(agent, { type: 'image', imageId: key });
    const current = identify(req);
    if (!current || !allowed(current, agent)) return fail(res, 403, 'Agent access required');
    if ('error' in result) return fail(res, 503, result.error);
    if ('messages' in result) return json(res, 200, result);
    const picture = result.picture;
    if (!picture || !['image/png', 'image/jpeg', 'image/webp'].includes(picture.mimeType)) return fail(res, 404, 'Image not found');
    res.writeHead(200, { 'Content-Type': picture.mimeType, 'X-Content-Type-Options': 'nosniff' });
    res.end(Buffer.from(picture.data, 'base64'));
    return;
  }
  if (device && threads) {
    if (!allowed(device, threads)) return fail(res, 403, 'Agent access required');
    const automation = new URLSearchParams(req.url!.split('?')[1]).get('automation');
    if (automation !== null && !/^[a-f0-9-]{36}$/.test(automation)) return fail(res, 400, 'Invalid automation');
    if (automation && !device.admin && !hasAutomation(threads, automation)) return fail(res, 404, 'Unknown automation');
    const result = await requestRunner(threads, { type: 'threads', automation: automation ?? manualThreadSource });
    const current = identify(req);
    if (!current || !allowed(current, threads)) return fail(res, 403, 'Agent access required');
    if (automation && !current.admin && !hasAutomation(threads, automation)) return fail(res, 404, 'Unknown automation');
    return json(res, 'error' in result ? 503 : 200, result);
  }
  if (device && (instructions || automations || renameDevice)) {
    if (method === 'GET') {
      const visible = (id: string) => allowed(device, id);
      return json(res, 200, instructions ? agentInstructions(visible) : automationList(visible));
    }
    const body = await readBody(req, res);
    if (!body) return;
    const current = identify(req);
    if (!current) return fail(res, 401, 'Pair this device first');
    const visible = (id: string) => allowed(current, id);
    if (automations) {
      try {
        return json(res, 200, manageAutomation(body, visible));
      } catch (error) {
        return fail(res, 400, (error as Error).message);
      }
    }
    const { id } = body;
    if (typeof id !== 'string' || !id) return fail(res, 400, instructions ? 'Invalid agent ID' : 'Invalid device ID');
    if (instructions) {
      if (!visible(id)) return fail(res, 403, 'Agent access required');
      if (installationBackupActive() || managing(id)) return fail(res, 409, 'VM operation in progress');
      let result;
      try {
        result = updateAgentInstructions(id, 'replace', body.instructions);
      } catch (error) {
        if (error instanceof Error && !('code' in error)) return fail(res, 400, error.message);
        throw error;
      }
      sync();
      return json(res, 200, result);
    }
    if (!current.admin && id !== current.id) return fail(res, 403, 'Cannot rename another device');
    const name = displayName(body.name);
    if (!name) return fail(res, 400, 'Invalid device name');
    const row = store().prepare(`UPDATE devices SET name = ? WHERE id = ?
      RETURNING id, person, name, admin, agents, last_active, email`).get(name, id);
    if (!row) return fail(res, 404, 'Device not found');
    return json(res, 200, toDevice(row));
  }
  if (feedback) {
    if (!device) return fail(res, 401, 'Pair this device first');
    if (!allowed(device, feedback)) return fail(res, 403, 'Agent access required');
    const identity = accessIdentity(req);
    const authorized = () => {
      const current = lookupDevice(device.id);
      return Boolean(current && allowed(current, feedback) && (!identity || identity.expires > Date.now()));
    };
    const body = await readBody(req, res);
    if (!body) return;
    if (!authorized()) return fail(res, 403, 'Agent access required');
    const { kind, text, history, previousNote } = body;
    if ((kind !== 'browser' && kind !== 'device' && kind !== 'terminal') || typeof text !== 'string' || !text.trim() || text.length > 4000 ||
      (previousNote !== undefined && (typeof previousNote !== 'string' || previousNote.length > 500)) ||
      !Array.isArray(history) || history.length > 4 || history.some(line => typeof line !== 'string' || line.length > 4000)) {
      return fail(res, 400, 'Invalid feedback direction');
    }
    const controller = new AbortController();
    const { signal } = controller;
    res.once('close', () => controller.abort());
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const progress = (stage: string) => {
      if (!signal.aborted) res.write(JSON.stringify({ progress: stage }) + '\n');
    };
    const result = await requestRunner(feedback, { type: 'feedback', kind, text, history, previousNote }, { signal, device: device.id, authorized, progress });
    if (!signal.aborted) res.end(JSON.stringify(authorized() ? result : { error: 'Agent access required' }) + '\n');
    return;
  }
  if (path !== '/api/pair' && !device?.admin) {
    return device ? fail(res, 403, 'Admin access required') : fail(res, 401, 'Pair this device first');
  }
  if (path === '/api/resources') return json(res, 200, resources());
  if (path === '/api/system') return json(res, 200, systemStatus());
  if (path === '/api/backups' && method === 'GET') {
    const result = await backupStatus(machine);
    if (!identify(req)?.admin) return fail(res, 403, 'Admin access required');
    return json(res, 200, { ...result, installation: installationBackupStatus() });
  }
  if (installation && method === 'GET') return json(res, 200, installationBackupStatus());
  if (schedule && method === 'GET') {
    if (schedule !== installationScheduleId && !canScheduleBackup(schedule)) return fail(res, 404, 'Unknown managed agent');
    const blocked = schedule === installationScheduleId ? installationBackupBlock() : vmBackupBlock(schedule);
    return json(res, 200, blocked ? { schedule: null, blocked } : backupScheduleStatus(schedule));
  }
  if (vm && method === 'GET') {
    const result = machine(vm);
    return result ? json(res, 200, result) : fail(res, 404, 'Unknown agent');
  }
  if (path === '/api/provision' && method === 'GET') return json(res, 200, provisioning());
  if (path === '/api/settings' && method === 'GET') return json(res, 200, settings());
  const body = await readBody(req, res);
  if (!body) return;
  const identity = accessIdentity(req);
  if (identity && identity.expires <= Date.now()) return fail(res, 403, 'Cloudflare sign-in expired');
  if (path === '/api/pair') {
    const { code } = body;
    const name = displayName(body.name);
    if (typeof code !== 'string' || !/^[\w-]{24}$/.test(code) || !name) {
      return fail(res, 400, 'Invalid code or device name');
    }
    const paired = pair(code, name, identity);
    if (!paired) return fail(res, 403, 'Invalid or expired code');
    if (typeof paired === 'string') return fail(res, 403, paired);
    const secure = req.headers.origin?.startsWith('https://') ? '; Secure' : '';
    res.setHeader('Set-Cookie', `cloud_agents_device=${paired.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=34560000${secure}`);
    console.info('Device paired', paired.device.id, paired.device.admin ? 'admin' : 'member', paired.device.email ? 'public' : 'private');
    return json(res, 200, profile(paired.device));
  }

  const db = store();
  // A device can be revoked while this request reads its body.
  if (!device || !db.prepare('SELECT 1 FROM devices WHERE id = ? AND admin = 1').get(device.id)) {
    return fail(res, 401, 'Pair this device first');
  }
  if (path === '/api/agent-groups') {
    if (installationBackupActive()) return fail(res, 409, 'Wait for the full backup to finish');
    let layout;
    try {
      layout = saveAgentLayout(body);
    } catch (error) {
      if (error instanceof Error && !('code' in error)) return fail(res, 400, error.message);
      throw error;
    }
    sync();
    return json(res, 200, { layout });
  }
  if (mcp) {
    if (!['list', 'set', 'remove', 'test'].includes(String(body.action))) return fail(res, 400, 'Invalid MCP action');
    const result = await requestRunner(mcp, { type: 'mcp', request: body as McpRequest });
    if (!identify(req)?.admin) return fail(res, 403, 'Admin access required');
    return json(res, 'error' in result ? 400 : 200, result);
  }
  if (skills) {
    if (!isSkillAction(body.action)) return fail(res, 400, 'Invalid skill action');
    const result = await requestRunner(skills, { type: 'skills', request: body as SkillRequest });
    if (!identify(req)?.admin) return fail(res, 403, 'Admin access required');
    return json(res, 'error' in result ? 400 : 200, result);
  }
  if (env) {
    if (!['list', 'set', 'remove'].includes(String(body.action))) return fail(res, 400, 'Invalid environment action');
    const result = await requestRunner(env, { type: 'environment', request: body as EnvironmentRequest });
    if (!identify(req)?.admin) return fail(res, 403, 'Admin access required');
    return json(res, 'error' in result ? 400 : 200, result);
  }
  if (target) {
    if (!allowed(device, target)) return fail(res, 403, 'Agent access required');
    if (typeof body.action !== 'string' || !['status', 'generate', 'identity', 'test', 'clone', 'archive', 'github-register', 'github-check', 'github-disconnect'].includes(body.action)) {
      return fail(res, 400, 'Invalid workspace action');
    }
    const result = await requestRunner(target, { type: 'workspace', request: body as WorkspaceRequest });
    if (!identify(req)?.admin) return fail(res, 403, 'Admin access required');
    return json(res, 'error' in result ? 400 : 200, result);
  }
  if (installation) {
    const reason = queueInstallationBackup();
    return reason ? fail(res, 409, reason) : json(res, 202, { queued: true });
  }
  if (schedule) {
    if (schedule !== installationScheduleId && !canScheduleBackup(schedule)) return fail(res, 404, 'Unknown managed agent');
    const blocked = schedule === installationScheduleId ? installationBackupBlock() : vmBackupBlock(schedule);
    if (blocked) return fail(res, 409, blocked);
    if (backupScheduleStatus(schedule).running) return fail(res, 409, 'Scheduled backup in progress');
    try {
      return json(res, 200, saveBackupSchedule(schedule, body));
    } catch (error) {
      if (error instanceof Error && !('code' in error)) return fail(res, 400, error.message);
      throw error;
    }
  }
  if (path === '/api/backups/storage') {
    if (installationBackupActive() || backupUploadActive()) return fail(res, 409, 'Wait for the backup to finish');
    try { return json(res, 200, updateBackupStorage(body)); }
    catch (error) { return fail(res, 400, storageError(error)); }
  }
  if (path === '/api/backups/delete') {
    try {
      deleteBackup(body);
      return json(res, 200, { ok: true });
    } catch (error) {
      return fail(res, 400, error instanceof Error && !('code' in error) ? error.message : 'Could not delete the backup');
    }
  }
  if (path === '/api/backups') {
    try {
      await restoreBackup(body, machine, () => identify(req)?.admin === true);
      return json(res, 202, { ok: true });
    } catch (error) {
      if (!identify(req)?.admin) return fail(res, 403, 'Admin access required');
      return fail(res, 400, error instanceof Error && !('code' in error) ? error.message : 'Could not read the backup');
    }
  }
  if (vm || path === '/api/provision') {
    try {
      const result = vm ? machine(vm, body) : createAgent(body, machine);
      return result ? json(res, 202, result) : fail(res, 404, 'Unknown agent');
    } catch (error) {
      if (error instanceof Error && !('code' in error)) return fail(res, 400, error.message);
      throw error;
    }
  }
  if (path === '/api/settings') {
    if (installationBackupActive() || (body.scope === 'agent' && typeof body.id === 'string' && managing(body.id))) {
      return fail(res, 409, 'VM operation in progress');
    }
    let result;
    try {
      result = updateSettings(body);
    } catch (error) {
      if (error instanceof Error && !('code' in error)) return fail(res, 400, error.message);
      throw error;
    }
    sync();
    return json(res, 200, result);
  }
  if (path === '/api/qr') {
    const { url } = body;
    const origin = typeof url === 'string' && url.match(/^(.*)\/#pair=[\w-]{24}$/)?.[1];
    if (!origin || (origin !== req.headers.origin && origin !== publicOrigin)) {
      return fail(res, 400, 'Invalid pairing URL');
    }
    const qr = spawnSync('qrencode', ['-o', '-', '-s', '6'], { input: url });
    if (qr.status !== 0) return fail(res, 503, 'QR encoding unavailable');
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(qr.stdout);
    return;
  }
  if (path === '/api/invite') {
    const own = body.own === true;
    const { admin, agents = own ? [] : undefined } = body;
    if ((body.own !== undefined && typeof body.own !== 'boolean') || typeof admin !== 'boolean' || !Array.isArray(agents)
      || (own ? !admin || agents.length : !admin && !agents.length) || agents.some(id => typeof id !== 'string' || !slug.test(id))) {
      return fail(res, 400, 'Invalid admin flag or agent list');
    }
    if (!admin) {
      const error = memberGrantError(agents);
      if (error) return fail(res, 400, error);
    }
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : null;
    if ((body.email !== undefined || identity) && (!publicOrigin || !email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
      return fail(res, 400, 'Enter a valid Cloudflare email');
    }
    const ownIssuerValid = () => identify(req)?.id === device.id && canInviteOwn(db, device, email);
    if (email) {
      if (own && !ownIssuerValid()) return fail(res, 403, 'Cannot invite your own device for this sign-in');
      try {
        await allowInvite(email);
      } catch (error) {
        return fail(res, 503, (error as Error).message);
      }
      if (!own && !identify(req)?.admin) return fail(res, 403, 'Admin access required');
      if (!admin) {
        const error = memberGrantError(agents);
        if (error) return fail(res, 400, error);
      }
    }
    const invitation = own
      ? transaction(db, () => ownIssuerValid() ? invite(db, true, [], email, device) : undefined)
      : invite(db, admin, agents, email);
    if (!invitation) return fail(res, 403, 'Cannot invite your own device for this sign-in');
    console.info('Device invite created by', device.id, admin ? 'admin' : 'member', email ? 'public' : 'private');
    return json(res, 200, { ...invitation, origin: email ? publicOrigin : req.headers.origin });
  }

  const { id } = body;
  if (typeof id !== 'string' || !id) return fail(res, 400, 'Invalid device ID');
  if (path === '/api/devices/grants') {
    const { agents } = body;
    if (!Array.isArray(agents) || agents.some(id => typeof id !== 'string' || !slug.test(id))) {
      return fail(res, 400, 'Invalid agent list');
    }
    const previous = lookupDevice(id);
    if (!previous) return fail(res, 404, 'Device not found');
    if (previous.admin) return fail(res, 403, 'Cannot edit admin access');
    const next = [...new Set(agents)];
    const error = memberGrantError(next, previous.agents);
    if (error) return fail(res, 400, error);
    db.prepare('UPDATE devices SET agents = ? WHERE id = ?').run(JSON.stringify(next), id);
    const updated = { ...previous, agents: next };
    console.info('Device grants updated', updated.id, 'by', device.id);
    revoke(id, updated.agents);
    return json(res, 200, updated);
  }
  if (id === device.id) return fail(res, 403, 'Cannot revoke this device');
  // Keep a private recovery path for each user who has one.
  if (identity && db.prepare(`
    SELECT 1 FROM devices AS target WHERE target.id = ? AND target.admin = 1 AND target.email IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM devices AS other WHERE other.id <> target.id AND other.admin = 1 AND other.email IS NULL
          AND other.person = target.person
      )
  `).get(id)) {
    return fail(res, 403, 'Keep at least one private administrator for recovery');
  }
  if (!db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes) return fail(res, 404, 'Device not found');
  console.info('Device revoked', id, 'by', device.id);
  revoke(id);
  json(res, 200, {});
}

function bootstrap() {
  const db = store();
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM devices WHERE admin = 1 LIMIT 1').get()) return;
    db.exec('DELETE FROM invites');
    return invite(db, true, []);
  });
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === 'bootstrap') {
    const entry = bootstrap();
    if (entry) console.log(entry.code);
    else {
      console.error('An admin device is already paired');
      process.exitCode = 1;
    }
  } else {
    console.error('Usage: node auth.ts bootstrap');
    process.exitCode = 1;
  }
}
