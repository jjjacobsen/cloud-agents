import { createHash } from 'node:crypto';
import type { ProviderUsage, UsageProvider, UsageResult, UsageWindow } from '../../packages/protocol/usage.ts';
import { AgentCredentials } from './providers.ts';

const endpoints = {
  'openai-codex': 'https://chatgpt.com/backend-api/wham/usage',
  'opencode-go': 'https://opencode.ai/inference/go/v1/usage',
  openrouter: 'https://openrouter.ai/api/v1/key',
};
const credentials = new AgentCredentials();
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const bearer = /^[\w.~+/-]+=*$/;
const responseLimit = 256 * 1024;
const dayMs = 86_400_000;

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const future = (value: number, now: number) => Number.isSafeInteger(value) && value > now && value <= 8.64e15 ? value : undefined;

class Denied extends Error {}

async function fetchUsage(provider: UsageProvider, token: string, accountId?: string) {
  const response = await fetch(endpoints[provider], {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      ...(accountId && { 'ChatGPT-Account-Id': accountId }),
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new Denied();
    throw new Error('Usage request failed');
  }
  if (!response.body) throw new Error('Missing usage response');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > responseLimit) throw new Error('Usage response too large');
    chunks.push(chunk);
  }
  return object(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
}

function codexWindows(value: unknown, now: number, feature?: UsageWindow['feature']): UsageWindow[] {
  const rate = object(value);
  const allowed = rate?.allowed === true && rate.limit_reached === false;
  return (['primary', 'secondary'] as const).flatMap(window => {
    const entry = object(rate?.[`${window}_window`]);
    const percent = finite(entry?.used_percent);
    if (!entry || percent === undefined || percent < 0) return [];
    const durationSeconds = count(entry.limit_window_seconds);
    const absolute = count(entry.reset_at);
    const relative = count(entry.reset_after_seconds);
    const resetsAt = (absolute === undefined ? undefined : future(absolute < 1e12 ? absolute * 1000 : absolute, now))
      ?? (relative === undefined ? undefined : future(now + relative * 1000, now));
    return [{ window, feature, durationSeconds, usedPercent: Math.min(percent, 100), resetsAt, exhausted: percent >= 100 && !allowed }];
  });
}

async function codexUsage(token: string, now: number, accountId?: string): Promise<ProviderUsage> {
  const payload = await fetchUsage('openai-codex', token, accountId);
  const windows = codexWindows(payload?.rate_limit, now);
  if (Array.isArray(payload?.additional_rate_limits)) {
    for (const item of payload.additional_rate_limits) {
      const limit = object(item);
      const spark = [limit?.limit_name, limit?.metered_feature].some(name => typeof name === 'string' && /spark|bengalfox/i.test(name));
      windows.push(...codexWindows(limit?.rate_limit, now, spark ? 'spark' : 'additional'));
    }
  }
  const resetCredits = count(object(payload?.rate_limit_reset_credits)?.available_count);
  const spendBlocked = object(payload?.spend_control)?.reached === true;
  if (!windows.length && resetCredits === undefined && !spendBlocked) return { provider: 'openai-codex', status: 'unavailable' };

  // Business allowances are per member, not per workspace. Require both IDs from the usage response.
  const userId = payload?.user_id;
  const accountKey = accountId && accountId === payload?.account_id && typeof userId === 'string'
    && (/^user-[a-z0-9]{16,64}$/i.test(userId) || uuid.test(userId))
    ? createHash('sha256').update(`cloud-agents:usage:openai-codex:v1\0${accountId.toLowerCase()}\0${userId}`).digest('hex')
    : undefined;
  return { provider: 'openai-codex', status: 'ok', windows, accountKey, resetCredits, spendBlocked };
}

async function openCodeUsage(token: string, now: number): Promise<ProviderUsage> {
  const usage = object((await fetchUsage('opencode-go', token))?.usage);
  const windows = (['rolling', 'weekly', 'monthly'] as const).flatMap(window => {
    const entry = object(usage?.[window]);
    const usedPercent = finite(entry?.percent);
    if (!entry || usedPercent === undefined || usedPercent < 0 || usedPercent > 100) return [];
    const time = entry.resetsAt;
    const resetsAt = typeof time === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(time)
      ? future(Date.parse(time), now) : undefined;
    return [{ window, usedPercent, resetsAt, exhausted: entry.status === 'rate-limited' || usedPercent === 100 }];
  });
  return windows.length ? { provider: 'opencode-go', status: 'ok', windows } : { provider: 'opencode-go', status: 'unavailable' };
}

function routerReset(schedule: unknown, now: number) {
  const date = new Date(now);
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  if (schedule === 'daily') return midnight + dayMs;
  if (schedule === 'weekly') return midnight + (7 - (date.getUTCDay() + 6) % 7) * dayMs;
  if (schedule === 'monthly') return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

async function openRouterUsage(token: string, now: number): Promise<ProviderUsage> {
  const data = object((await fetchUsage('openrouter', token))?.data);
  const usageUsd = finite(data?.usage);
  const limitUsd = data?.limit === null ? null : finite(data?.limit);
  if (usageUsd === undefined || usageUsd < 0 || limitUsd === undefined || (limitUsd !== null && limitUsd < 0)) {
    return { provider: 'openrouter', status: 'unavailable' };
  }
  const remaining = finite(data?.limit_remaining);
  return {
    provider: 'openrouter', status: 'ok', usageUsd, limitUsd,
    remainingUsd: limitUsd === null || remaining === undefined ? null : Math.max(0, remaining),
    resetsAt: limitUsd === null ? undefined : routerReset(data?.limit_reset, now),
  };
}

async function query(provider: UsageProvider, now: number): Promise<ProviderUsage> {
  try {
    const auth = await credentials.read(provider);
    if (provider === 'openai-codex') {
      if (auth?.type !== 'oauth') return { provider, status: 'not_configured' };
      if (typeof auth.access !== 'string' || !bearer.test(auth.access) || finite(auth.expires) === undefined) return { provider, status: 'unavailable' };
      // Read the saved access token without invoking Pi's refresh or write path.
      if (auth.expires <= now) return { provider, status: 'expired' };
      const accountId = typeof auth.accountId === 'string' && uuid.test(auth.accountId) ? auth.accountId : undefined;
      return await codexUsage(auth.access, now, accountId);
    }
    const key = auth?.type === 'api_key' ? auth.key : provider === 'openrouter' && auth?.type === 'oauth' ? auth.access : undefined;
    if (!key) return { provider, status: 'not_configured' };
    if (typeof key !== 'string' || !bearer.test(key)) return { provider, status: 'unavailable' };
    return await (provider === 'opencode-go' ? openCodeUsage(key, now) : openRouterUsage(key, now));
  } catch (error) {
    return { provider, status: error instanceof Denied ? 'denied' : 'unavailable' };
  }
}

export async function providerUsage(): Promise<UsageResult> {
  const fetchedAt = Date.now();
  return { fetchedAt, providers: await Promise.all((['openai-codex', 'opencode-go', 'openrouter'] as const).map(provider => query(provider, fetchedAt))) };
}
