import type { DatabaseSync } from 'node:sqlite';
import type { Credential } from '@earendil-works/pi-ai';
import type { BrokerMetric, Connection, ConnectionUsage, Limits, Meter } from '../../packages/protocol/broker.ts';
import type { ProviderUsage, UsageProvider, UsageWindow } from '../../packages/protocol/usage.ts';
import { credentialUsage, exaBillingBalance } from './broker-provider-usage.ts';

export class LimitError extends Error {}

type Subscription = 'openai-codex' | 'opencode-go';
type Totals = { daily: number; monthly: number; missingDay: number; missingMonth: number };
type CallTotals = { tokens: number; cost: number };
type WindowRow = { day: string; daily: number; monthly: number; sampled_at: number | null; used_percent: number | null; resets_at: number | null };
type Snapshot = { sampledAt: number } & ({ provider: UsageProvider; usage: ProviderUsage } | { provider: 'exa'; balance: number | null });

const zero = { daily: 0, monthly: 0, missingDay: 0, missingMonth: 0 };
const cacheMs = 60_000;
const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const month = (day: string) => day.slice(0, 7);
const limited = (limits: Limits) => limits.daily !== undefined || limits.monthly !== undefined;
const subscription = (provider: Connection['provider']): provider is Subscription => provider === 'openai-codex' || provider === 'opencode-go';
const usageProvider = (provider: Connection['provider']): provider is UsageProvider => provider !== 'exa' && provider !== 'typesafe';
const usableWindow = (provider: Subscription, window: Limits['window']) => provider === 'openai-codex'
  ? window === 'primary' || window === 'secondary'
  : window === 'rolling' || window === 'weekly' || window === 'monthly';
const selectableWindows = (usage: ProviderUsage) => 'windows' in usage ? usage.windows.filter(window => !window.feature) : [];
const amount = (value: number) => Number.isFinite(value) && value >= 0;
const noExaBilling = 'A valid Exa billing read is required for USD limits. Ask the connection owner to check the billing key';
const noTypeSafeCost = 'TypeSafe cost estimates are unavailable. Clear the USD limits in settings';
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
  if (limits.monthly !== undefined && totals.monthly >= limits.monthly) {
    return `Monthly ${scope} limit reached. Wait until the next UTC month or ask the connection owner to increase the limit`;
  }
  if ((limits.daily !== undefined && totals.missingDay) || (limits.monthly !== undefined && totals.missingMonth)) {
    return 'Usage cost is missing for this limit period. Ask the connection owner to check the provider or wait for the period to reset';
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
  const dayRows = db.prepare(`
    SELECT agent, model, calls, tokens, cost FROM broker_usage_daily
    WHERE connection = ? AND day = ? AND calls > 0 ORDER BY agent, model
  `);
  const monthRows = db.prepare(`
    SELECT agent, SUM(cost) AS monthly, SUM(cost_missing) AS missingMonth,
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

  const queues = new Map<string, Set<() => void>>();
  async function acquire(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const waiting = queues.get(id);
    if (waiting) {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const abort = () => {
        waiting.delete(resolve);
        reject(signal.reason);
      };
      waiting.add(resolve);
      signal.addEventListener('abort', abort, { once: true });
      try { await promise; }
      finally { signal.removeEventListener('abort', abort); }
    } else queues.set(id, new Set());
    return () => {
      const queue = queues.get(id)!;
      const next = queue.values().next().value;
      if (!next) queues.delete(id);
      else {
        queue.delete(next);
        next();
      }
    };
  }

  function recordAt(id: string, day: string, agent: string, model: string, calls: number, { tokens, cost }: CallTotals, previousMissing = 0) {
    try {
      const known = amount(cost);
      addCall.run(id, day, agent, model, calls, Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : 0,
        known ? cost : 0, Number(!known) - previousMissing);
    } catch {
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

  function dollarTotals(id: string, day: string) {
    const rows = monthRows.all(day, day, id, `${month(day)}-01`, day) as (Totals & { agent: string })[];
    const total = { ...zero };
    const byAgent = new Map<string, Totals>();
    for (const row of rows) {
      byAgent.set(row.agent, row);
      total.daily += row.daily;
      total.monthly += row.monthly;
      total.missingDay += row.missingDay;
      total.missingMonth += row.missingMonth;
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
    if (subscription(connection.provider)) {
      if (limits.window !== undefined || limited(limits)) return 'Subscription usage is account-wide. Use connection limits, not agent limits';
    } else if (limits.window !== undefined) return noDollarWindow;
  }

  return {
    invalidate(id: string): void {
      snapshots.delete(id);
      clearBaseline.run(id);
    },
    lock(connection: Connection, agent: string, signal: AbortSignal) {
      if (!subscription(connection.provider) && (limited(connection.limits) ||
          connection.grants.some(grant => grant.agent === agent && limited(grant.limits)))) {
        return acquire(connection.id, signal);
      }
    },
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
          if (blocked) throw new LimitError(blocked);
          return;
        }
        if (limits.window !== undefined) throw new LimitError(noDollarWindow);
        if (provider === 'typesafe') throw new LimitError(noTypeSafeCost);
        if (provider === 'exa') {
          const value = connection.billing && await snapshot(id, provider);
          if (!value || !('balance' in value) || value.balance === null) throw new LimitError(noExaBilling);
        }
        const { total, byAgent } = dollarTotals(id, utcDay());
        const blocked = capped(total, limits, 'connection') ?? capped(byAgent.get(agent) ?? zero, grant.limits, 'agent');
        if (blocked) throw new LimitError(blocked);
      } catch (error) {
        if (error instanceof LimitError) throw error;
        throw new LimitError('Could not check the connection limits. Ask the connection owner to check broker storage');
      }
    },
    begin(connection: Connection, agent: string, model: string) {
      const day = utcDay();
      const { id } = connection;
      // Commit unknown cost before dispatch. Settlement updates the same UTC bucket.
      recordAt(id, day, agent, model, 1, { tokens: 0, cost: NaN });
      return (totals?: CallTotals) => recordAt(id, day, agent, model, totals ? 0 : -1, totals ?? { tokens: 0, cost: 0 }, 1);
    },
    record(connection: Connection, agent: string, model: string, totals: CallTotals): void {
      recordAt(connection.id, utcDay(), agent, model, 1, totals);
    },
    async usage(connection: Connection): Promise<ConnectionUsage> {
      try {
        const { id, provider, grants, limits } = connection;
        const value = usageProvider(provider) || (provider === 'exa' && connection.billing) ? await snapshot(id, provider) : undefined;
        const exaBalance = value && 'balance' in value ? value.balance : undefined;
        const day = utcDay();
        const showCost = provider !== 'exa' || typeof exaBalance === 'number';
        const today = dayRows.all(id, day) as BrokerMetric[];
        if (!showCost) for (const row of today) row.cost = 0;
        const view = { id, today, ...(value && 'usage' in value && { usage: value.usage }), ...(exaBalance !== undefined && { exaBalance }) };
        if (subscription(provider) && value) {
          return { ...view, meter: subscriptionMeter(connection, provider, value), agents: {} };
        }
        const { total, byAgent } = showCost ? dollarTotals(id, day) : { total: zero, byAgent: new Map<string, Totals>() };
        const block = (totals: Totals, limits: Limits, scope: 'connection' | 'agent') => !limited(limits) ? undefined
          : limits.window !== undefined ? noDollarWindow : !showCost ? noExaBilling : provider === 'typesafe' ? noTypeSafeCost : capped(totals, limits, scope);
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
