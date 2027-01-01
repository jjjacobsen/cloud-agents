import type { DatabaseSync } from 'node:sqlite';
import type { Credential } from '@earendil-works/pi-ai';
import type { BrokerMetric, Connection, ConnectionUsage, Limits, Meter } from '../../packages/protocol/broker.ts';
import { subscriptionWindows, type ProviderUsage, type Subscription, type UsageProvider, type UsageWindow } from '../../packages/protocol/usage.ts';
import { credentialUsage, exaBillingBalance } from './broker-provider-usage.ts';

export class LimitError extends Error {
  readonly scope?: 'connection' | 'agent';
  constructor(message: string, scope?: 'connection' | 'agent') {
    super(message);
    this.scope = scope;
  }
}

type Totals = { daily: number; monthly: number; missingDay: number };
type CallTotals = { tokens: number; cost: number };
type UsageDay = { start: number; at: number; since?: number };
type WindowRow = { day: string; daily: number; monthly: number; sampled_at: number | null; used_percent: number | null; resets_at: number | null };
type Snapshot = { sampledAt: number } & ({ provider: UsageProvider; usage: ProviderUsage } | { provider: 'exa'; balance: number | null });

const zero = { daily: 0, monthly: 0, missingDay: 0 };
const cacheMs = 60_000;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const recentMs = 48 * hourMs;
const minuteAt = (now: number) => Math.floor(now / minuteMs) * minuteMs;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const month = (day: string) => day.slice(0, 7);
const limited = (limits: Limits) => limits.daily !== undefined;
const subscription = (provider: Connection['provider']): provider is Subscription => provider === 'openai-codex' || provider === 'opencode-go';
const usageProvider = (provider: Connection['provider']): provider is UsageProvider => provider !== 'exa';
const liveKey = (id: string, day: string, agent: string) => JSON.stringify([id, day, agent]);
const usableWindow = (provider: Subscription, window: Limits['window']) => subscriptionWindows[provider].some(choice => choice === window);
const selectableWindows = (usage: ProviderUsage) => 'windows' in usage ? usage.windows.filter(window => !window.feature) : [];
const amount = (value: number) => Number.isFinite(value) && value >= 0;
const noExaBilling = 'A valid Exa billing read is required for USD limits. Ask the connection owner to check the billing key';
const noDollarWindow = 'Clear the usage window in settings. This connection uses USD limits';
const selectWindow = 'Select a provider usage window for the connection limit in settings';
const currentWindow = (window: UsageWindow, now: number) => window.resetsAt === undefined ? window.usedPercent === 0 : now < window.resetsAt;

function periodPoints(row: WindowRow | undefined, day: string) {
  return {
    daily: row?.day === day ? row.daily : 0,
    monthly: row && month(row.day) === month(day) ? row.monthly : 0,
  };
}

function capped(totals: Totals, limits: Limits, scope: 'connection' | 'agent'): string | undefined {
  if (limits.daily !== undefined && totals.daily >= limits.daily) {
    return `Daily ${scope} limit reached. Wait until 00:00 UTC or ask the connection owner to increase the limit`;
  }
  if (limits.daily !== undefined && totals.missingDay) {
    return 'Usage cost is missing today. Ask the connection owner to check the provider or wait until 00:00 UTC';
  }
}

function meter({ daily, monthly }: Totals, blocked?: string): Meter {
  return { daily, monthly, ...(blocked && { blocked }) };
}

export function makeMeter(db: DatabaseSync, secrets: (id: string) => Promise<{ credential?: Credential; billingKey?: string }>) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS broker_usage_daily (
      connection TEXT NOT NULL, day TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
      calls INTEGER NOT NULL, tokens INTEGER NOT NULL, cost REAL NOT NULL, cost_missing INTEGER NOT NULL,
      PRIMARY KEY (connection, day, agent, model)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS broker_usage_recent (
      connection TEXT NOT NULL, at INTEGER NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL,
      calls INTEGER NOT NULL, tokens INTEGER NOT NULL, cost REAL NOT NULL,
      PRIMARY KEY (connection, at, agent, model)
    ) WITHOUT ROWID, STRICT;
    CREATE INDEX IF NOT EXISTS broker_usage_recent_at ON broker_usage_recent (at);
    CREATE TABLE IF NOT EXISTS broker_usage_tracking (started_at INTEGER PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS broker_usage_windows (
      connection TEXT NOT NULL, window TEXT NOT NULL, day TEXT NOT NULL,
      daily REAL NOT NULL, monthly REAL NOT NULL, sampled_at INTEGER, used_percent REAL, resets_at INTEGER,
      PRIMARY KEY (connection, window)
    ) STRICT;
  `);
  const addCall = db.prepare(`
    INSERT INTO broker_usage_daily (connection, day, agent, model, calls, tokens, cost, cost_missing)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (connection, day, agent, model) DO UPDATE SET calls = calls + excluded.calls,
      tokens = tokens + excluded.tokens, cost = cost + excluded.cost, cost_missing = cost_missing + excluded.cost_missing
  `);
  // Old UTC totals have no timestamps. Start a separate breakdown without backfilling them.
  db.prepare(`INSERT INTO broker_usage_tracking SELECT ? WHERE NOT EXISTS (SELECT 1 FROM broker_usage_tracking)`).run(Date.now());
  const trackedSince = db.prepare('SELECT started_at FROM broker_usage_tracking').get()!.started_at as number;
  const addRecent = db.prepare(`
    INSERT INTO broker_usage_recent (connection, at, agent, model, calls, tokens, cost)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (connection, at, agent, model) DO UPDATE SET calls = calls + excluded.calls,
      tokens = tokens + excluded.tokens, cost = cost + excluded.cost
  `);
  const deleteRecent = db.prepare('DELETE FROM broker_usage_recent WHERE at < ?');
  let nextPrune = 0;
  function pruneRecent(now: number) {
    if (now < nextPrune) return;
    deleteRecent.run(minuteAt(now) - recentMs);
    nextPrune = now + hourMs;
  }
  pruneRecent(Date.now());

  const dayRows = db.prepare(`
    SELECT agent, model, SUM(calls) AS calls, SUM(tokens) AS tokens, SUM(cost) AS cost FROM broker_usage_recent
    WHERE connection = ? AND at BETWEEN ? AND ? AND calls > 0
    GROUP BY agent, model ORDER BY agent, model
  `);
  const costRows = db.prepare(`
    SELECT agent, SUM(cost) AS monthly,
      COALESCE(SUM(cost) FILTER (WHERE day = ?), 0) AS daily,
      COALESCE(SUM(cost_missing) FILTER (WHERE day = ?), 0) AS missingDay
    FROM broker_usage_daily WHERE connection = ? AND day BETWEEN ? AND ? GROUP BY agent
  `);
  const getWindow = db.prepare('SELECT * FROM broker_usage_windows WHERE connection = ? AND window = ?');
  const setWindow = db.prepare(`
    INSERT INTO broker_usage_windows (connection, window, day, daily, monthly, sampled_at, used_percent, resets_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (connection, window) DO UPDATE SET day = excluded.day, daily = excluded.daily, monthly = excluded.monthly,
      sampled_at = excluded.sampled_at, used_percent = excluded.used_percent, resets_at = excluded.resets_at
  `);
  const clearBaseline = db.prepare('UPDATE broker_usage_windows SET sampled_at = NULL, used_percent = NULL, resets_at = NULL WHERE connection = ?');

  const live = new Map<string, number>();

  function recordAt(id: string, at: number, agent: string, model: string, calls: number, { tokens, cost }: CallTotals, previousMissing = 0) {
    const now = Date.now();
    const minute = minuteAt(at);
    const known = amount(cost);
    const change = [agent, model, calls, Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0, known ? cost : 0];
    pruneRecent(now);
    db.exec('BEGIN');
    try {
      addCall.run(id, utcDay(at), ...change, Number(!known) - previousMissing);
      if (minute >= minuteAt(now) - recentMs) addRecent.run(id, minute, ...change);
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      throw new Error('Could not record broker usage');
    }
  }

  // Requests share an in-flight fetch. No timers or upstream work on unmetered calls.
  const snapshots = new Map<string, { provider: Snapshot['provider']; pending: Promise<Snapshot>; until: number }>();
  async function snapshot(id: string, provider: Snapshot['provider']): Promise<Snapshot> {
    const cached = snapshots.get(id);
    if (cached?.provider === provider && cached.until > Date.now()) return cached.pending;
    const entry = { provider, until: Infinity, pending: fetchSnapshot(id, provider).then(value => {
      if (snapshots.get(id) !== entry) return snapshot(id, provider);
      const { sampledAt } = value;
      const day = utcDay(sampledAt);
      const windows = 'usage' in value ? selectableWindows(value.usage) : [];
      entry.until = Math.min(sampledAt + cacheMs, Date.parse(day) + 86_400_000, ...windows.flatMap(window => window.resetsAt ?? []));
      if (subscription(provider)) {
        for (const window of windows) {
          if (usableWindow(provider, window.window) && currentWindow(window, sampledAt)) recordWindow(id, window, sampledAt, day);
        }
      }
      return value;
    }) };
    snapshots.set(id, entry);
    return entry.pending;
  }

  async function fetchSnapshot(id: string, provider: Snapshot['provider']): Promise<Snapshot> {
    try {
      const { credential, billingKey } = await secrets(id);
      if (provider === 'exa') {
        const balance = (await exaBillingBalance(billingKey)) ?? null;
        return { provider, balance, sampledAt: Date.now() };
      }
      const usage = await credentialUsage(provider, credential);
      return { provider, usage, sampledAt: Date.now() };
    } catch {
      const sampledAt = Date.now();
      return provider === 'exa' ? { provider, balance: null, sampledAt } : { provider, sampledAt, usage: { provider, status: 'unavailable' } };
    }
  }

  function dollarTotals(id: string, day: string, start = day) {
    const rows = costRows.all(day, day, id, start, day) as (Totals & { agent: string })[];
    const total = { ...zero };
    const byAgent = new Map<string, Totals>();
    for (const row of rows) {
      // An unsettled marker only blocks when its call is no longer live, including after restart.
      row.missingDay -= live.get(liveKey(id, day, row.agent)) ?? 0;
      byAgent.set(row.agent, row);
      total.daily += row.daily;
      total.monthly += row.monthly;
      total.missingDay += row.missingDay;
    }
    return { total, byAgent };
  }

  function recordWindow(id: string, window: UsageWindow, at: number, day: string) {
    const row = getWindow.get(id, window.window) as WindowRow | undefined;
    if (row?.sampled_at != null && at <= row.sampled_at) return;
    const points = periodPoints(row, day);
    const reset = row?.resets_at != null && row.resets_at <= at;
    // At a UTC day boundary, attribute only deltas between adjacent samples.
    // After a longer gap, establish a baseline instead of charging old spend to the new day.
    const delta = row?.sampled_at != null && row.used_percent != null && (row.day === day || at - row.sampled_at <= cacheMs)
      ? (reset ? window.usedPercent : Math.max(0, window.usedPercent - row.used_percent)) : 0;
    setWindow.run(id, window.window, day, points.daily + delta, points.monthly + delta,
      at, window.usedPercent, window.resetsAt ?? (reset ? null : row?.resets_at ?? null));
  }

  function subscriptionMeter(connection: Connection, provider: Subscription, value: Snapshot): Meter {
    const { id, limits } = connection;
    const selected = limits.window;
    if (!selected || !usableWindow(provider, selected)) return meter(zero, limited(limits) ? selectWindow : undefined);
    const now = Date.now();
    const day = utcDay(now);
    const totals = { ...zero, ...periodPoints(getWindow.get(id, selected) as WindowRow | undefined, day) };
    if (!limited(limits)) return meter(totals);
    const usage = 'usage' in value ? value.usage : undefined;
    const window = usage && selectableWindows(usage).find(window => window.window === selected);
    if (!window || !currentWindow(window, now) || now >= value.sampledAt + cacheMs || utcDay(value.sampledAt) !== day) {
      return meter(totals, usage?.status === 'expired'
        ? 'Provider sign-in expired. Ask the connection owner to refresh or reconnect the subscription'
        : 'Provider usage window unavailable. Retry in a minute or ask the connection owner to check the subscription');
    }
    if (window.exhausted || (usage && 'spendBlocked' in usage && usage.spendBlocked)) {
      return meter(totals, 'Provider usage is limited. Wait for the upstream reset or ask the connection owner to check the subscription');
    }
    return meter(totals, capped(totals, limits, 'connection'));
  }

  function grantBlock(connection: Connection, limits: Limits) {
    if (!limited(limits)) return;
    if (subscription(connection.provider)) return 'Subscription usage is account-wide. Use connection limits, not agent limits';
    if (limits.window !== undefined) return noDollarWindow;
  }

  function dollarBlock(connection: Connection, agent: string) {
    const { id, provider, limits } = connection;
    if (subscription(provider)) return;
    const grant = connection.grants.find(grant => grant.agent === agent);
    if (limits.daily === undefined && grant?.limits.daily === undefined) return;
    const { total, byAgent } = dollarTotals(id, utcDay());
    const all = capped(total, limits, 'connection');
    if (all) return new LimitError(all, 'connection');
    const own = grant && capped(byAgent.get(agent) ?? zero, grant.limits, 'agent');
    if (own) return new LimitError(own, 'agent');
  }

  return {
    invalidate(id: string): void {
      snapshots.delete(id);
      clearBaseline.run(id);
    },
    dollarBlock,
    async check(connection: Connection, agent: string): Promise<void> {
      try {
        const grant = connection.grants.find(grant => grant.agent === agent);
        if (!grant) throw new LimitError('Ask the connection owner to grant this agent access to the connection');
        const badGrant = grantBlock(connection, grant.limits);
        if (badGrant) throw new LimitError(badGrant);
        if (!limited(connection.limits) && !limited(grant.limits)) return;

        const { id, provider, limits } = connection;
        if (subscription(provider)) {
          if (!limits.window || !usableWindow(provider, limits.window)) throw new LimitError(selectWindow);
          const { blocked } = subscriptionMeter(connection, provider, await snapshot(id, provider));
          if (blocked) throw new LimitError(blocked, 'connection');
          return;
        }
        if (limits.window !== undefined) throw new LimitError(noDollarWindow);
        if (provider === 'exa') {
          const value = connection.billing && await snapshot(id, provider);
          if (!value || !('balance' in value) || value.balance === null) throw new LimitError(noExaBilling);
        }
        const blocked = dollarBlock(connection, agent);
        if (blocked) throw blocked;
      } catch (error) {
        if (error instanceof LimitError) throw error;
        throw new LimitError('Could not check the connection limits. Ask the connection owner to check broker storage');
      }
    },
    begin({ id, provider }: Connection, agent: string, model: string) {
      if (subscription(provider)) return (totals?: CallTotals) => {
        if (totals) recordAt(id, Date.now(), agent, model, 1, totals);
      };
      const at = Date.now();
      const key = liveKey(id, utcDay(at), agent);
      // Commit unknown cost before dispatch. Settlement uses the same day and minute.
      recordAt(id, at, agent, model, 1, { tokens: 0, cost: NaN });
      live.set(key, (live.get(key) ?? 0) + 1);
      return (totals?: CallTotals) => {
        const count = live.get(key)! - 1;
        if (count) live.set(key, count);
        else live.delete(key);
        recordAt(id, at, agent, model, totals ? 0 : -1, totals ?? { tokens: 0, cost: 0 }, 1);
      };
    },
    usageDay(timeZone = 'UTC'): UsageDay | undefined {
      if (typeof timeZone !== 'string') return;
      const now = Date.now();
      let date;
      try { date = new Intl.DateTimeFormat('en', { timeZone, dateStyle: 'short' }); }
      catch (error) {
        if (error instanceof RangeError) return;
        throw error;
      }
      pruneRecent(now);
      // Find the first local minute once per request, not once per agent, model or usage row.
      const today = date.format(now);
      let before = minuteAt(now) - recentMs;
      let start = minuteAt(now);
      while (start - before > minuteMs) {
        const mid = minuteAt((start + before) / 2);
        if (date.format(mid) === today) start = mid;
        else before = mid;
      }
      return { start, at: minuteAt(now), since: trackedSince > start ? trackedSince : undefined };
    },
    async usage(connection: Connection, local: UsageDay): Promise<ConnectionUsage> {
      try {
        const { id, provider, grants, limits } = connection;
        const value = usageProvider(provider) || (provider === 'exa' && connection.billing) ? await snapshot(id, provider) : undefined;
        const exaBalance = value && 'balance' in value ? value.balance : undefined;
        const day = utcDay();
        const showCost = provider !== 'exa' || typeof exaBalance === 'number';
        const today = dayRows.all(id, local.start, local.at) as BrokerMetric[];
        if (!showCost) for (const row of today) row.cost = 0;
        const view = { id, today, todaySince: local.since, ...(value && 'usage' in value && { usage: value.usage }), ...(exaBalance !== undefined && { exaBalance }) };
        if (subscription(provider) && value) {
          return { ...view, meter: subscriptionMeter(connection, provider, value), agents: {} };
        }
        const { total, byAgent } = showCost ? dollarTotals(id, day, `${month(day)}-01`) : { total: zero, byAgent: new Map<string, Totals>() };
        const block = (totals: Totals, limits: Limits, scope: 'connection' | 'agent') => !limited(limits) ? undefined
          : limits.window !== undefined ? noDollarWindow : !showCost ? noExaBilling : capped(totals, limits, scope);
        return {
          ...view, meter: meter(total, block(total, limits, 'connection')),
          agents: Object.fromEntries(grants.map(grant => {
            const totals = byAgent.get(grant.agent) ?? zero;
            return [grant.agent, meter(totals, block(totals, grant.limits, 'agent'))];
          })),
        };
      } catch {
        throw new Error('Could not read broker usage');
      }
    },
  };
}
