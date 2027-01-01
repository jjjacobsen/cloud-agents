import type { ProviderEvent } from './index.ts';
import type { ProviderUsage, UsageWindow } from './usage.ts';

export const brokerProviders = ['openrouter', 'vercel-ai-gateway', 'openai-codex', 'opencode-go', 'exa'] as const;
export type BrokerProvider = typeof brokerProviders[number];
export type Limits = { daily?: number; window?: UsageWindow['window'] };
export type Grant = { agent: string; limits: Limits };
export type Connection = { id: string; name: string; provider: BrokerProvider; grants: Grant[]; limits: Limits; billing: boolean };
export type BrokerAction =
  | { action: 'list' }
  | { action: 'usage'; id?: string; timeZone?: string }
  | { action: 'order-usage'; ids: string[] }
  | { action: 'save'; id: string; name: string; grants: Grant[]; limits: Limits }
  | { action: 'remove' | 'refresh'; id: string }
  | { action: 'login'; id?: string; name: string; provider: BrokerProvider; method: 'oauth' | 'api_key'; key?: string; billingKey?: string }
  | { action: 'reply'; login: string; promptId: string; answer: string }
  | { action: 'poll' | 'cancel'; login: string };
export type BrokerMetric = { agent: string; model: string; calls: number; tokens: number; cost: number };
export type Meter = { daily: number; monthly: number; blocked?: string };
export type ConnectionUsage = {
  id: string; usage?: ProviderUsage; exaBalance?: number | null; meter: Meter; agents: Record<string, Meter>;
  today: BrokerMetric[];
  /** Timestamp when timed tracking began, if it began during the requested local day. */
  todaySince?: number;
};
export type BrokerResult = { connections?: Connection[]; usage?: ConnectionUsage[]; login?: string; events?: ProviderEvent[]; error?: string };
export type BrokerIdentity = { person: string; device: string; agents: string[] };
export type BrokerCatalog = { id: string; name: string; provider: BrokerProvider; models: unknown[] };
export type BrokerCall = { op: 'chat' | 'image' | 'classify' | 'search' | 'contents'; id: string; model: string; sessionId?: string; input: unknown };
