export type UsageProvider = 'openai-codex' | 'opencode-go' | 'openrouter';

// All timestamps are Unix milliseconds.
export type UsageWindow = {
  window: 'primary' | 'secondary' | 'rolling' | 'weekly' | 'monthly';
  feature?: 'spark' | 'additional';
  durationSeconds?: number;
  usedPercent: number;
  resetsAt?: number;
  exhausted: boolean;
};

export type ProviderUsage =
  | { provider: UsageProvider; status: 'not_configured' | 'expired' | 'denied' | 'unavailable' }
  | { provider: 'openai-codex'; status: 'ok'; windows: UsageWindow[]; accountKey?: string; resetCredits?: number; spendBlocked?: boolean }
  | { provider: 'opencode-go'; status: 'ok'; windows: UsageWindow[] }
  // OpenRouter reports lifetime key spend and the key's own cap, not the account balance.
  | { provider: 'openrouter'; status: 'ok'; usageUsd: number; limitUsd: number | null; remainingUsd: number | null; resetsAt?: number };

// Group only matching provider and accountKey. With no accountKey, keep the result per agent.
export type UsageResult = { fetchedAt: number; providers: ProviderUsage[] };
