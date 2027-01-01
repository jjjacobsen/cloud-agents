export type CreditProvider = 'openrouter' | 'vercel-ai-gateway';
export type UsageProvider = 'openai-codex' | 'opencode-go' | CreditProvider;

export const subscriptionWindows = {
  'openai-codex': ['primary', 'secondary'],
  'opencode-go': ['rolling', 'weekly', 'monthly'],
} as const;
export type Subscription = keyof typeof subscriptionWindows;

// All timestamps are Unix milliseconds.
export type UsageWindow = {
  window: typeof subscriptionWindows[Subscription][number];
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
