import { createHash, createHmac } from 'node:crypto';
import type { Credential } from '@earendil-works/pi-ai';
import type { CreditProvider, ProviderUsage, UsageProvider, UsageResult, UsageWindow } from '../../packages/protocol/usage.ts';
import { AgentCredentials } from './providers.ts';

const endpoints = {
  'openai-codex': 'https://chatgpt.com/backend-api/wham/usage',
  'opencode-go': 'https://opencode.ai/inference/go/v1/usage',
  openrouter: 'https://openrouter.ai/api/v1/credits',
  'vercel-ai-gateway': 'https://ai-gateway.vercel.sh/v1/credits',
};
const credentials = new AgentCredentials();
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const bearer = /^[\w.~+/-]+=*$/;
const responseLimit = 256 * 1024;

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : undefined;
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const future = (value: number, now: number) => Number.isSafeInteger(value) && value > now && value <= 8.64e15 ? value : undefined;

class Denied extends Error {}

async function fetchUsage(url: string, token: string, headers?: Record<string, string>, timeout = 10_000) {
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...headers },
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

async function codexUsage(token: string, now: number, accountId?: string, includeAccountKey?: boolean): Promise<ProviderUsage> {
  const payload = await fetchUsage(endpoints['openai-codex'], token, accountId ? { 'ChatGPT-Account-Id': accountId } : undefined);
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
  const accountKey = includeAccountKey && accountId && accountId === payload?.account_id && typeof userId === 'string'
    && (/^user-[a-z0-9]{16,64}$/i.test(userId) || uuid.test(userId))
    ? createHash('sha256').update(`cloud-agents:usage:openai-codex:v1\0${accountId.toLowerCase()}\0${userId}`).digest('hex')
    : undefined;
  return { provider: 'openai-codex', status: 'ok', windows, ...(accountKey && { accountKey }), resetCredits, spendBlocked };
}

async function openCodeUsage(token: string, now: number): Promise<ProviderUsage> {
  const usage = object((await fetchUsage(endpoints['opencode-go'], token))?.usage);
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

async function creditUsage(provider: CreditProvider, token: string): Promise<ProviderUsage> {
  const payload = await fetchUsage(endpoints[provider], token);
  let balanceUsd;
  if (provider === 'openrouter') {
    const data = object(payload?.data);
    // Grant credits can have separate restrictions. Do not count them as prepaid balance.
    const purchased = finite(data?.total_credits);
    const used = finite(data?.total_usage);
    if (purchased !== undefined && purchased >= 0 && used !== undefined && used >= 0) balanceUsd = purchased - used;
  } else {
    const balance = payload?.balance;
    if (typeof balance === 'string' && /^-?\d+(?:\.\d+)?$/.test(balance)) balanceUsd = finite(Number(balance));
  }
  return balanceUsd === undefined ? { provider, status: 'unavailable' } : { provider, status: 'ok', balanceUsd };
}

export async function credentialUsage(provider: UsageProvider, auth?: Credential, now = Date.now(), challenge?: Buffer): Promise<ProviderUsage> {
  let keyGroup: string | undefined;
  try {
    if (provider === 'openai-codex') {
      if (auth?.type !== 'oauth') return { provider, status: 'not_configured' };
      if (typeof auth.access !== 'string' || !bearer.test(auth.access) || finite(auth.expires) === undefined) return { provider, status: 'unavailable' };
      // Read the saved access token without invoking Pi's refresh or write path.
      if (auth.expires <= now) {
        if (typeof auth.refresh !== 'string' || !auth.refresh.trim()) return { provider, status: 'expired', reauthRequired: true };
        return { provider, status: 'expired' };
      }
      const accountId = typeof auth.accountId === 'string' && uuid.test(auth.accountId) ? auth.accountId : undefined;
      return await codexUsage(auth.access, now, accountId, Boolean(challenge));
    }
    const key = auth?.type === 'api_key' ? auth.key : provider === 'openrouter' && auth?.type === 'oauth' ? auth.access : undefined;
    if (!key) return { provider, status: 'not_configured' };
    if (typeof key !== 'string' || !bearer.test(key)) return { provider, status: 'unavailable' };
    if (challenge) keyGroup = createHmac('sha256', key).update(`cloud-agents:usage:${provider}:v1\0`).update(challenge).digest('hex');
    const result = await (provider === 'opencode-go' ? openCodeUsage(key, now) : creditUsage(provider, key));
    return keyGroup ? { ...result, keyGroup } : result;
  } catch (error) {
    return { provider, status: error instanceof Denied ? 'denied' : 'unavailable', ...(keyGroup && { keyGroup }) };
  }
}

export async function exaBillingBalance(billingKey?: string): Promise<number | null | undefined> {
  if (!billingKey) return undefined;
  if (!bearer.test(billingKey)) return null;
  try {
    const payload = await fetchUsage('https://api.exa.ai/admin/billing/balance', billingKey, { 'Exa-Beta': 'admin-api-2026-12-09' }, 5000);
    return finite(payload?.balanceDollars) ?? null;
  } catch {
    return null;
  }
}

async function query(provider: UsageProvider, now: number, challenge: Buffer): Promise<ProviderUsage> {
  try {
    return await credentialUsage(provider, await credentials.read(provider), now, challenge);
  } catch {
    return { provider, status: 'unavailable' };
  }
}

export async function providerUsage(challenge: string): Promise<UsageResult> {
  const fetchedAt = Date.now();
  const nonce = Buffer.from(challenge, 'hex');
  const providers = Object.keys(endpoints) as UsageProvider[];
  return { fetchedAt, providers: await Promise.all(providers.map(provider => query(provider, fetchedAt, nonce))) };
}
