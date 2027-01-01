export type CreditProvider = 'openrouter' | 'vercel-ai-gateway';
export type UsageProvider = 'openai-codex' | 'opencode-go' | CreditProvider;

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
  | { provider: UsageProvider; status: 'not_configured' | 'denied' | 'unavailable' }
  | { provider: 'openai-codex'; status: 'expired'; reauthRequired?: true }
  | { provider: 'openai-codex'; status: 'ok'; windows: UsageWindow[]; resetCredits?: number; spendBlocked?: boolean }
  | { provider: 'opencode-go'; status: 'ok'; windows: UsageWindow[] }
  | { provider: CreditProvider; status: 'ok'; balanceUsd: number };
