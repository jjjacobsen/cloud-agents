import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allowed, identify, type Device } from './auth.ts';

const pushTTL = 300;
const pushLifetime = pushTTL * 1000;
const pingLifetime = 15_000;
const clickLifetime = 86_400_000;
const pushPaths = new Map([
  ['https://fcm.googleapis.com', /^\/(?:fcm\/send|wp|preprod\/wp)\/[\w:-]+$/],
  ['https://jmt17.google.com', /^\/fcm\/send\/[\w:-]+$/],
  ['https://updates.push.services.mozilla.com', /^\/wpush\/v[12]\/[\w-]+$/],
]);

export type Dismissal = { agent: string; thread?: string; through: number };

type Target = {
  device_id: string;
  endpoint: string | null;
  subject: string | null;
  sound: number;
  tested_at: number;
  push_id: string | null;
  push_agent: string | null;
  push_slug: string | null;
  push_message: string | null;
  push_thread: string | null;
  pushed_at: number;
};

let database: DatabaseSync | undefined;

function store() {
  if (database) return database;
  const dir = join(homedir(), '.local', 'state', 'cloud-agents-client');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'notifications.sqlite');
  closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path, { timeout: 1000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS vapid (
      id INTEGER PRIMARY KEY CHECK (id = 1), private_key TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS targets (
      device_id TEXT PRIMARY KEY, endpoint TEXT UNIQUE, subject TEXT,
      sound INTEGER NOT NULL DEFAULT 0, tested_at INTEGER NOT NULL DEFAULT 0,
      last_run TEXT, push_id TEXT, push_agent TEXT, push_slug TEXT, pushed_at INTEGER,
      ping_agent TEXT, ping_at INTEGER, push_message TEXT, push_thread TEXT
    );
    CREATE TABLE IF NOT EXISTS links (
      first TEXT NOT NULL, second TEXT NOT NULL, PRIMARY KEY (first, second)
    );
    CREATE TABLE IF NOT EXISTS dismissals (
      device TEXT NOT NULL, source TEXT NOT NULL, agent TEXT NOT NULL, thread TEXT NOT NULL,
      through INTEGER NOT NULL, PRIMARY KEY (device, agent, thread)
    );
  `);
  const columns = db.prepare('PRAGMA table_info(targets)').all();
  for (const column of ['push_message', 'push_thread']) {
    if (!columns.some(row => row.name === column)) db.exec(`ALTER TABLE targets ADD COLUMN ${column} TEXT`);
  }
  return database = db;
}

function pruneDismissals(db: DatabaseSync, now: number) {
  db.prepare('DELETE FROM dismissals WHERE through <= ?').run(now - clickLifetime);
}

function linkedDevices(db: DatabaseSync, id: string, lookup: (id: string) => Device | undefined) {
  const linked = new Map<string, Device>();
  for (const row of db.prepare(`SELECT second AS peer FROM links WHERE first = ?
    UNION ALL SELECT first FROM links WHERE second = ?`).all(id, id)) {
    const peer = lookup(row.peer as string);
    if (peer) linked.set(peer.id, peer);
  }
  return linked;
}

function webPushURL(endpoint: unknown) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return;
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return;
  if (/^(?:[a-z0-9-]+\.)+push\.apple\.com$/.test(url.hostname)) {
    if (/^\/[\w-]+$/.test(url.pathname)) return url;
  } else if (pushPaths.get(url.origin)?.test(url.pathname)) return url;
}

let keys: { privateKey: ReturnType<typeof createPrivateKey>; publicKey: string } | undefined;

function vapid() {
  if (keys) return keys;
  const db = store();
  const saved = db.prepare('SELECT private_key FROM vapid WHERE id = 1');
  if (!saved.get()) {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    db.prepare('INSERT INTO vapid VALUES (1, ?) ON CONFLICT(id) DO NOTHING')
      .run(privateKey.export({ type: 'pkcs8', format: 'pem' }));
  }
  const privateKey = createPrivateKey(saved.get()!.private_key as string);
  const { x, y } = createPublicKey(privateKey).export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url');
  return keys = { privateKey, publicKey };
}

function clearEndpoint(deviceId: string, endpoint: string) {
  store().prepare(`UPDATE targets SET endpoint = NULL, subject = NULL, push_id = NULL,
    push_agent = NULL, push_slug = NULL, push_message = NULL, push_thread = NULL, pushed_at = NULL
    WHERE device_id = ? AND endpoint = ?`).run(deviceId, endpoint);
}

const tokens = new Map<string, { expires: number; header: string }>();

function authorization(aud: string, sub: string) {
  const now = Math.floor(Date.now() / 1000);
  const tokenKey = JSON.stringify([aud, sub]);
  const cached = tokens.get(tokenKey);
  if (cached && cached.expires > now + 60) return cached.header;
  // Apple asks senders to reuse their VAPID tokens for at least one hour.
  const { privateKey, publicKey } = vapid();
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const expires = now + 12 * 3600;
  const jwt = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({ aud, exp: expires, sub })}`;
  const signature = sign('sha256', Buffer.from(jwt), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const header = `vapid t=${jwt}.${signature}, k=${publicKey}`;
  tokens.set(tokenKey, { expires, header });
  return header;
}

async function sendPush(target: Target) {
  const url = webPushURL(target.endpoint)!;
  const headers = { Authorization: authorization(url.origin, target.subject!), TTL: String(pushTTL) };
  let response;
  try {
    response = await fetch(url, {
      method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
  } catch {
    console.error('Could not send Web Push alert');
    return false;
  }
  if (response.status === 404 || response.status === 410) clearEndpoint(target.device_id, target.endpoint!);
  else if (!response.ok) console.error(`Web Push rejected an alert (${response.status})`);
  void response.body?.cancel().catch(() => {});
  return response.ok;
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function readBody(req: IncomingMessage, res: ServerResponse) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 4096) {
      req.resume();
      json(res, 413, { error: 'Request body too large' });
      return;
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  json(res, 400, { error: 'Expected a JSON object' });
}

function agentPath(slug: string, thread: string | null) {
  return `/c/${encodeURIComponent(slug)}` + (thread ? `?thread=${encodeURIComponent(thread)}` : '');
}

export async function notifications(
  req: IncomingMessage, res: ServerResponse, device: Device,
  lookupAgent: (id: string) => { name: string; slug: string } | undefined,
  lookupDevice: (id: string) => Device | undefined,
  publishDismissal: (deviceId: string, dismissal: Dismissal) => void,
): Promise<void> {
  const db = store();
  const getTarget = () => db.prepare('SELECT * FROM targets WHERE device_id = ?').get(device.id) as Target | undefined;
  if (req.method === 'GET') {
    const query = new URLSearchParams(req.url!.split('?', 2)[1]);
    const target = getTarget();
    const id = query.get('id');
    const routeAgent = query.get('agent');
    if (routeAgent !== null) {
      // Recheck access when an older custom alert no longer owns the pending slot.
      const agent = target?.endpoint && query.get('device') === device.id && allowed(device, routeAgent) && lookupAgent(routeAgent);
      return json(res, 200, agent ? { path: agentPath(agent.slug, query.get('thread')) } : null);
    }
    if (query.has('pending') || id !== null) {
      if (!target?.endpoint || !target.push_id ||
        (target.push_agent && !allowed(device, target.push_agent)) ||
        target.pushed_at <= Date.now() - (id === null ? pushLifetime : clickLifetime) ||
        (id !== null && target.push_id !== id)) return json(res, 200, null);
      const agent = target.push_agent ? lookupAgent(target.push_agent) : undefined;
      if (id !== null) return json(res, 200, { path: agent ? agentPath(agent.slug, target.push_thread) : '/' });
      const route = target.push_agent ? {
        device: device.id, agent: target.push_agent, thread: target.push_thread, expires: target.pushed_at + clickLifetime,
      } : undefined;
      return json(res, 200, {
        id: target.push_id, name: target.push_agent ? agent?.name : null,
        message: route && target.push_message, route, at: route && target.pushed_at,
      });
    }
    const now = Date.now();
    pruneDismissals(db, now);
    const linked = linkedDevices(db, device.id, lookupDevice);
    const recent = db.prepare('SELECT source, agent, thread, through FROM dismissals WHERE device = ?')
      .all(device.id) as (Dismissal & { source: string })[];
    const dismissals = recent.filter(({ source, agent }) => {
      const peer = linked.get(source);
      return peer && allowed(peer, agent) && allowed(device, agent) && lookupAgent(agent);
    }).map(({ agent, thread, through }) => thread ? { agent, thread, through } : { agent, through });
    return json(res, 200, {
      device: device.id, alerts: Boolean(target?.endpoint), sound: Boolean(target?.sound),
      publicKey: vapid().publicKey, since: now, linked: [...linked.keys()], dismissals,
    });
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return json(res, 405, { error: 'Method not allowed' });
  }
  const body = await readBody(req, res);
  if (!body) return;
  const current = identify(req);
  if (current?.id !== device.id) return json(res, 401, { error: 'Pair this device first' });
  switch (body.action) {
    case 'link': {
      if (!current.admin) return json(res, 403, { error: 'Admin access required' });
      const { device: peer, enabled } = body;
      if (typeof peer !== 'string' || !peer || peer === current.id || typeof enabled !== 'boolean') {
        return json(res, 400, { error: 'Expected another device and a link setting' });
      }
      if (!lookupDevice(peer)?.admin) return json(res, 404, { error: 'Administrator device not found' });
      const [first, second] = [current.id, peer].sort();
      if (enabled) db.prepare('INSERT INTO links VALUES (?, ?) ON CONFLICT DO NOTHING').run(first, second);
      else {
        db.prepare('DELETE FROM dismissals WHERE (device = ? AND source = ?) OR (source = ? AND device = ?)')
          .run(first, second, first, second);
        db.prepare('DELETE FROM links WHERE first = ? AND second = ?').run(first, second);
      }
      break;
    }
    case 'dismiss': {
      const { agent, thread } = body;
      if (typeof agent !== 'string' || !agent || (thread !== undefined && (typeof thread !== 'string' || !/^[a-f0-9-]{36}$/i.test(thread)))) {
        return json(res, 400, { error: 'Expected an agent and optional thread' });
      }
      if (!allowed(current, agent)) return json(res, 403, { error: 'Agent access required' });
      if (!lookupAgent(agent)) return json(res, 404, { error: 'Unknown agent' });
      const through = Date.now();
      pruneDismissals(db, through);
      const dismissal: Dismissal = thread === undefined ? { agent, through } : { agent, thread, through };
      const save = db.prepare(`INSERT INTO dismissals (device, source, agent, thread, through) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(device, agent, thread) DO UPDATE SET source = excluded.source, through = excluded.through`);
      publishDismissal(current.id, dismissal);
      for (const peer of linkedDevices(db, current.id, lookupDevice).values()) {
        if (!allowed(peer, agent)) continue;
        save.run(peer.id, current.id, agent, thread ?? '', through);
        publishDismissal(peer.id, dismissal);
      }
      break;
    }
    case 'enable': {
      const url = webPushURL(body.endpoint);
      if (!url) return json(res, 200, { unsupported: true });
      const endpoint = url.href;
      const previous = db.prepare('SELECT device_id FROM targets WHERE endpoint = ? AND device_id <> ?').get(endpoint, device.id);
      if (previous) clearEndpoint(previous.device_id as string, endpoint);
      db.prepare(`INSERT INTO targets (device_id, endpoint, subject) VALUES (?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET endpoint = excluded.endpoint, subject = excluded.subject,
        push_id = NULL, push_agent = NULL, push_slug = NULL, push_message = NULL, push_thread = NULL, pushed_at = NULL`)
        .run(device.id, endpoint, req.headers.origin!);
      break;
    }
    case 'disable': {
      const target = getTarget();
      if (target?.endpoint) clearEndpoint(device.id, target.endpoint);
      break;
    }
    case 'sound': {
      if (typeof body.enabled !== 'boolean') return json(res, 400, { error: 'Expected a sound setting' });
      db.prepare(`INSERT INTO targets (device_id, sound) VALUES (?, ?)
        ON CONFLICT(device_id) DO UPDATE SET sound = excluded.sound, ping_agent = NULL, ping_at = NULL`)
        .run(device.id, Number(body.enabled));
      break;
    }
    case 'ping': {
      if (typeof body.since !== 'number' || !Number.isSafeInteger(body.since)) return json(res, 400, { error: 'Expected a notification time' });
      const row = db.prepare(`SELECT ping_agent FROM targets WHERE device_id = ? AND sound = 1 AND ping_at >= ?`)
        .get(device.id, Math.max(body.since, Date.now() - pingLifetime));
      if (row) db.prepare('UPDATE targets SET ping_agent = NULL, ping_at = NULL WHERE device_id = ?').run(device.id);
      return json(res, 200, { ping: Boolean(row && allowed(current, row.ping_agent as string)) });
    }
    case 'test': {
      const target = getTarget();
      if (!target?.endpoint) return json(res, 409, { error: 'Enable browser alerts first' });
      const now = Date.now();
      if (now - target.tested_at < 5000) return json(res, 429, { error: 'Wait before sending another test alert' });
      db.prepare(`UPDATE targets SET tested_at = ?, push_id = ?, push_agent = NULL, push_slug = NULL,
        push_message = NULL, push_thread = NULL, pushed_at = ? WHERE device_id = ?`).run(now, randomUUID(), now, device.id);
      if (!await sendPush(target)) return json(res, 502, { error: 'The push service did not accept the test alert' });
      break;
    }
    default:
      return json(res, 400, { error: 'Unknown notification action' });
  }
  json(res, 200, {});
}

export async function notify(
  agent: { id: string; name: string; slug: string }, runId: string, lookup: (id: string) => Device | undefined,
  message?: string, thread?: string,
): Promise<void> {
  const db = store();
  const targets = db.prepare('SELECT * FROM targets WHERE endpoint IS NOT NULL OR sound = 1').all() as Target[];
  const update = db.prepare(`UPDATE targets SET last_run = ?,
    push_id = CASE WHEN endpoint IS NOT NULL THEN ? END,
    push_agent = CASE WHEN endpoint IS NOT NULL THEN ? END,
    push_slug = CASE WHEN endpoint IS NOT NULL THEN ? END,
    push_message = CASE WHEN endpoint IS NOT NULL THEN ? END,
    push_thread = CASE WHEN endpoint IS NOT NULL THEN ? END,
    pushed_at = CASE WHEN endpoint IS NOT NULL THEN ? END,
    ping_agent = CASE WHEN sound = 1 THEN ? END,
    ping_at = CASE WHEN sound = 1 THEN ? END
    WHERE device_id = ? AND last_run IS NOT ?`);
  const run = createHash('sha256').update(JSON.stringify([agent.id, runId])).digest('base64url');
  const now = Date.now();
  const custom = message || null;
  await Promise.all(targets.map(async target => {
    const device = lookup(target.device_id);
    if (!device) {
      if (target.endpoint) clearEndpoint(target.device_id, target.endpoint);
      db.prepare('UPDATE targets SET sound = 0, ping_agent = NULL, ping_at = NULL WHERE device_id = ?').run(target.device_id);
      return;
    }
    if (!allowed(device, agent.id)) return;
    const { changes } = update.run(run, randomUUID(), agent.id, agent.slug, custom, thread ?? null, now, agent.id, now, target.device_id, run);
    if (changes && target.endpoint) await sendPush(target);
  }));
}
