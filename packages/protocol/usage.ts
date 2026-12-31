export type CreditProvider = 'openrouter' | 'vercel-ai-gateway';
export type UsageProvider = 'openai-codex' | 'opencode-go' | CreditProvider;
export type UsageRequest = { type: 'usage'; challenge: string };

export function validUsageChallenge(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

// All timestamps are Unix milliseconds.
export type UsageWindow = {
  window: 'primary' | 'secondary' | 'rolling' | 'weekly' | 'monthly';
  feature?: 'spark' | 'additional';
  durationSeconds?: number;
  usedPercent: number;
  resetsAt?: number;
  exhausted: boolean;
};

export type ProviderUsage = (
  | { provider: UsageProvider; status: 'not_configured' | 'denied' | 'unavailable' }
  | { provider: 'openai-codex'; status: 'expired'; reauthRequired?: true }
  | { provider: 'openai-codex'; status: 'ok'; windows: UsageWindow[]; accountKey?: string; resetCredits?: number; spendBlocked?: boolean }
  | { provider: 'opencode-go'; status: 'ok'; windows: UsageWindow[] }
  | { provider: CreditProvider; status: 'ok'; balanceUsd: number }
) & { keyGroup?: string }; // Provider-scoped identifier for this refresh only.

export type UsageResult = { fetchedAt: number; providers: ProviderUsage[] };
