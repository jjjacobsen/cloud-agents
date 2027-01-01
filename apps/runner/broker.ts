import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Credential } from '@earendil-works/pi-ai';
import { revision } from '../../packages/protocol/revision.ts';
import type { ProviderEvent } from '../../packages/protocol/index.ts';
import { brokerProviders, type BrokerAction, type BrokerCall, type BrokerIdentity, type BrokerResult, type Connection, type Limits } from '../../packages/protocol/broker.ts';
import { subscriptionWindows } from '../../packages/protocol/usage.ts';
import { connections, credentialStore, db, persist, state, type Stored } from './broker-store.ts';
import { makeBrokerPi } from './broker-pi.ts';
import { listenStreams } from './broker-stream.ts';
import { LimitError, makeMeter } from './broker-usage.ts';
import { brokerExa } from './broker-exa.ts';

class SettingsError extends Error {}
const socket = join(state, 'broker.sock');
const engines = new Map<string, ReturnType<typeof makeBrokerPi>>();
db.exec('CREATE TABLE IF NOT EXISTS broker_usage_order (person TEXT PRIMARY KEY, ids TEXT NOT NULL) STRICT');
const getUsageOrder = db.prepare('SELECT ids FROM broker_usage_order WHERE person = ?');
const setUsageOrder = db.prepare(`INSERT INTO broker_usage_order (person, ids) VALUES (?, ?)
  ON CONFLICT (person) DO UPDATE SET ids = excluded.ids`);

function dailyLimits({ daily, window }: Limits): Limits {
  return daily === undefined ? {} : { daily, window };
}
// Drop retired monthly caps from loaded settings without changing daily caps or usage history.
for (const { connection } of connections.values()) {
  connection.limits = dailyLimits(connection.limits);
  for (const grant of connection.grants) grant.limits = dailyLimits(grant.limits);
}

let auth: DatabaseSync | undefined;
let settings: DatabaseSync | undefined;
function managed(agent: string) {
  settings ??= new DatabaseSync(join(state, 'settings.sqlite'), { readOnly: true, timeout: 1000 });
  return settings.prepare('SELECT 1 FROM machines WHERE id = ? AND retired = 0').get(agent);
}
function devices() {
  return auth ??= new DatabaseSync(join(state, 'auth.sqlite'), { timeout: 1000 });
}
function paired({ person, device }: BrokerIdentity) {
  return devices().prepare('SELECT 1 FROM devices WHERE person = ? AND id = ?').get(person, device);
}
function authorized(item: Stored, agent: string) {
  return item.connection.grants.some(grant => grant.agent === agent) && managed(agent) && devices().prepare(`SELECT 1 FROM devices
    WHERE person = ? AND (admin = 1 OR EXISTS (SELECT 1 FROM json_each(devices.agents) WHERE value = ?)) LIMIT 1`).get(item.owner, agent);
}
function owned(person: string, id: string) {
  const item = connections.get(id);
  if (!item || item.owner !== person) throw new SettingsError('Connection not found');
  return item;
}
function engine(item: Stored) {
  const { id, provider } = item.connection;
  let pi = engines.get(id);
  if (!pi) {
    pi = makeBrokerPi(provider, credentialStore(provider, () => item.credential, credential => {
      if (connections.get(id) !== item) throw new Error('Connection replaced');
      persist({ ...item, credential });
      item.credential = credential;
    }));
    engines.set(id, pi);
  }
  return pi;
}
const meter = makeMeter(db, async id => {
  const item = connections.get(id)!;
  if (item.credential.type === 'oauth' && item.credential.expires <= Date.now()) await engine(item).authenticate();
  return { credential: item.credential, billingKey: item.billingKey };
});

function permitted(agent: string, id: string) {
  const item = connections.get(id);
  try { return Boolean(item && authorized(item, agent)); }
  catch { return false; }
}

function catalog(agent: string) {
  return [...connections.values()].filter(item => authorized(item, agent)).map(item => {
    const { id, provider, name } = item.connection;
    return { id, provider, name, models: provider === 'exa' ? [] : engine(item).catalog() };
  });
}

async function run(agent: string, call: BrokerCall, emit: (data: unknown) => void, signal: AbortSignal, settled: (blocked?: LimitError) => void) {
  const item = connections.get(call.id);
  if (!item || !authorized(item, agent)) throw new Error('Connection unavailable');
  const { connection } = item;
  const supported = connection.provider === 'exa'
    ? (call.op === 'search' || call.op === 'contents') && call.model === call.op
    : engine(item).supports(call.op, call.model);
  if (!supported) throw new Error('Unsupported provider operation');
  const verify = () => {
    signal.throwIfAborted();
    if (connections.get(call.id) !== item || connection !== item.connection || !authorized(item, agent)) throw new Error('Connection changed');
  };
  try {
    await meter.check(connection, agent);
  } catch (error) {
    if (error instanceof LimitError && error.scope) {
      verify();
      settled(error);
    }
    throw error;
  }
  verify();
  const settle = meter.begin(connection, agent, call.model);
  let totals;
  try {
    totals = connection.provider === 'exa' ? await brokerExa(item.credential, call, emit, signal)
      : await engine(item).invoke(call, emit, signal);
  } finally {
    try {
      // Adapters return unknown cost after dispatch failures. A throw means no request was sent.
      settle(totals);
    } finally {
      const current = connections.get(call.id)?.connection;
      settled(current && meter.dollarBlock(current, agent));
    }
  }
}

function label(value: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 80 || /[\x00-\x1f]/.test(value)) throw new SettingsError('Enter a name of up to 80 characters');
  return value.trim();
}
function apiKey(value?: string) {
  if (!value || typeof value !== 'string' || /[^!-~]/.test(value)) throw new SettingsError('Enter a valid key');
  return value;
}
function limits(connection: Connection, input: Limits, agent = false): Limits {
  const { daily, window } = input;
  if (daily === undefined) return {};
  if (!Number.isFinite(daily) || daily < 0) throw new SettingsError('Invalid limit');
  const { provider } = connection;
  if (provider === 'openai-codex' || provider === 'opencode-go') {
    if (agent || !subscriptionWindows[provider].some(choice => choice === window)) throw new SettingsError('Select a connection usage window');
    return { daily, window };
  }
  if (provider === 'exa' && !connection.billing) throw new SettingsError('Usage limits unavailable');
  return { daily };
}

type Login = { identity: BrokerIdentity; controller: AbortController; events: ProviderEvent[];
  prompts: Map<string, (answer: string) => void>; timer: NodeJS.Timeout };
const logins = new Map<string, Login>();
function cancel(login: string) {
  const session = logins.get(login);
  if (!session) return;
  logins.delete(login);
  clearTimeout(session.timer);
  session.controller.abort();
}
function login(identity: BrokerIdentity, action: Extract<BrokerAction, { action: 'login' }>): BrokerResult {
  const { person } = identity;
  const { provider, method } = action;
  const name = label(action.name);
  if (!brokerProviders.includes(provider) || method !== (provider === 'openai-codex' ? 'oauth' : 'api_key')) throw new SettingsError('Unsupported provider login');
  const existing = action.id === undefined ? undefined : owned(person, action.id);
  if (existing && existing.connection.provider !== provider) throw new SettingsError('Provider mismatch');
  const id = existing?.connection.id ?? randomUUID();
  const billingKey = provider === 'exa' && action.billingKey ? apiKey(action.billingKey) : existing?.billingKey;
  const key = method === 'api_key' ? apiKey(action.key) : undefined;
  const token = randomUUID();
  const session: Login = { identity, controller: new AbortController(), events: [], prompts: new Map(), timer: setTimeout(() => cancel(token), 600_000) };
  logins.set(token, session);
  const { signal } = session.controller;
  const event = (event: ProviderEvent) => session.events.push(event);
  void (async () => {
    let credential: Credential | undefined;
    if (provider === 'exa') credential = { type: 'api_key', key: key! };
    else {
      const draft = makeBrokerPi(provider, credentialStore(provider, () => credential, value => { credential = value; }));
      await draft.login({ provider, method, key }, {
        signal, notify: event,
        async prompt(prompt, requestSignal) {
          const promptId = randomUUID();
          const abort = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
          abort.throwIfAborted();
          const { promise, resolve, reject } = Promise.withResolvers<string>();
          const stop = () => reject(abort.reason);
          abort.addEventListener('abort', stop, { once: true });
          session.prompts.set(promptId, resolve);
          event({ status: 'prompt', promptId, prompt });
          try { return await promise; }
          finally {
            abort.removeEventListener('abort', stop);
            session.prompts.delete(promptId);
            event({ status: 'dismiss', promptId });
          }
        },
      });
    }
    signal.throwIfAborted();
    if (!credential || !paired(identity) || connections.get(id) !== existing || (existing && existing.connection.grants.some(grant =>
        !devices().prepare('SELECT 1 FROM devices WHERE id=? AND (admin=1 OR EXISTS (SELECT 1 FROM json_each(agents) WHERE value=?))').get(identity.device, grant.agent)))) throw new Error('Login invalidated');
    const connection: Connection = { id, name, provider, billing: Boolean(billingKey), limits: existing?.connection.limits ?? {}, grants: existing?.connection.grants ?? [] };
    const item = { owner: person, connection, credential, billingKey };
    // Claim this identity only after successful sign-in, while the device still owns it.
    devices().prepare(`INSERT OR IGNORE INTO broker_people (person)
      SELECT person FROM devices WHERE id = ? AND person = ?`).run(identity.device, person);
    if (!paired(identity)) throw new Error('Login invalidated');
    persist(item);
    connections.set(id, item);
    engines.delete(id);
    if (existing) meter.invalidate(id);
    notify(id);
    event({ status: 'done' });
    if (provider !== 'exa') refresh(item);
  })().catch(() => event({ status: 'error', error: 'Could not connect provider. Check credentials and try again' }));
  return { login: token, events: [] };
}
function refresh(item: Stored) {
  void engine(item).refresh(AbortSignal.timeout(15_000)).then(() => notify(), () => console.warn('Could not refresh broker model catalog'));
}

async function control(identity: BrokerIdentity, action: BrokerAction): Promise<BrokerResult> {
  const { person, device } = identity;
  if (!paired(identity)) throw new SettingsError('Device access revoked');
  if (action.action !== 'usage' && 'id' in action && action.id !== undefined) {
    const item = owned(person, action.id);
    if (item.connection.grants.some(({ agent }) => authorized(item, agent) && !identity.agents.includes(agent))) {
      throw new SettingsError('Use a linked device with access to all granted agents');
    }
  }
  switch (action.action) {
    case 'list': case 'usage': {
      const mine = action.action === 'usage' && action.id !== undefined ? [owned(person, action.id).connection]
        : [...connections.values()].filter(item => item.owner === person).map(item => item.connection);
      if (action.action === 'list') return { connections: mine };
      const today = meter.usageDay(action.timeZone);
      if (!today) throw new SettingsError('Invalid time zone');
      if (action.id === undefined) {
        const saved = getUsageOrder.get(person);
        const ids: string[] = saved ? JSON.parse(saved.ids as string) : [];
        const positions = new Map(ids.map((id, index) => [id, index]));
        mine.sort((a, b) => (positions.get(a.id) ?? ids.length) - (positions.get(b.id) ?? ids.length));
      }
      return { connections: mine, usage: await Promise.all(mine.map(connection => meter.usage(connection, today))) };
    }
    case 'order-usage': {
      const { ids } = action;
      if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new SettingsError('Invalid usage card order');
      for (const id of ids) owned(person, id);
      setUsageOrder.run(person, JSON.stringify(ids));
      return {};
    }
    case 'login': return login(identity, action);
    case 'reply': case 'cancel': case 'poll': {
      const session = logins.get(action.login);
      if (!session || session.identity.person !== person || session.identity.device !== device) throw new SettingsError('Sign-in expired');
      if (action.action === 'cancel') { cancel(action.login); return {}; }
      if (action.action === 'reply' && typeof action.answer === 'string') session.prompts.get(action.promptId)?.(action.answer);
      const events = session.events.splice(0);
      if (events.some(event => event.status === 'done' || event.status === 'error')) cancel(action.login);
      return { events, login: action.login };
    }
    case 'save': {
      const item = owned(person, action.id);
      const next = { ...item.connection, name: label(action.name), limits: limits(item.connection, action.limits) };
      const seen = new Set<string>();
      next.grants = action.grants.map(({ agent, limits: input }) => {
        if (!identity.agents.includes(agent) || seen.has(agent)) throw new SettingsError('Agent access required');
        if (next.provider === 'exa' && [...connections.values()].some(other => other !== item && other.connection.provider === 'exa' && authorized(other, agent))) {
          throw new SettingsError('This agent already has an Exa connection');
        }
        seen.add(agent);
        return { agent, limits: limits(next, input, true) };
      });
      persist({ ...item, connection: next });
      item.connection = next;
      notify();
      return {};
    }
    case 'refresh': {
      const item = owned(person, action.id);
      await engine(item).refresh(AbortSignal.timeout(15_000));
      notify();
      return {};
    }
    case 'remove': {
      owned(person, action.id);
      db.prepare('DELETE FROM connections WHERE id = ?').run(action.id);
      connections.delete(action.id);
      engines.delete(action.id);
      notify(action.id);
      return {};
    }
    default: throw new SettingsError('Unknown provider action');
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/health') return res.end(JSON.stringify({ revision }));
  if (req.url === '/recheck' && req.method === 'POST') {
    notify();
    return res.writeHead(204).end();
  }
  if (req.url !== '/control' || req.method !== 'POST') return res.writeHead(404).end();
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { identity, action } = JSON.parse(Buffer.concat(chunks).toString());
    const result = await control(identity, action);
    res.end(JSON.stringify(result));
  } catch (error) {
    res.end(JSON.stringify({ error: error instanceof SettingsError ? error.message : 'Could not complete provider request' }));
  }
});
const notify = listenStreams(server, run, permitted, catalog);
if (existsSync(socket)) unlinkSync(socket);
await Promise.all([...connections.values()].filter(item => item.connection.provider !== 'exa').map(item => engine(item).restore()));
server.listen(socket, () => {
  for (const item of connections.values()) if (item.connection.provider !== 'exa') refresh(item);
});
