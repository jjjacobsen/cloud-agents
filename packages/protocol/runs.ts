export type RunOptions = { minutes?: number; tokens?: number; finalPrompt?: string };
export function validateOptions(value: unknown): RunOptions | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid turn options');
  const { minutes, tokens, finalPrompt } = value as RunOptions;
  if (minutes !== undefined && tokens !== undefined) throw new Error('Select one target');
  if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080)) throw new Error('Use 1 to 10080 minutes');
  if (tokens !== undefined && (!Number.isInteger(tokens) || tokens < 1 || tokens > 100000000)) throw new Error('Use 1 to 100000000 tokens');
  if (finalPrompt !== undefined && (typeof finalPrompt !== 'string' || finalPrompt.length > 8000)) throw new Error('Use up to 8000 characters for the final prompt');
  return { ...(minutes ? { minutes } : {}), ...(tokens ? { tokens } : {}), ...(finalPrompt?.trim() ? { finalPrompt: finalPrompt.trim() } : {}) };
}

export type RunStats = {
  id: string;
  options: RunOptions;
  started: number;
  ended?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  status: 'running' | 'finishing' | 'finished' | 'stopped' | 'failed';
};
export type AutomationNotification = 'off' | 'agent' | 'always';
export type Automation = {
  id: string;
  agent: string;
  name: string;
  prompt: string;
  enabled: boolean;
  trigger: 'schedule' | 'once' | 'webhook';
  cron?: string;
  timezone?: string;
  at?: number;
  fresh?: boolean;
  notification?: AutomationNotification;
  options?: RunOptions;
};
export type AutomationInfo = Automation & { pending: number; triggered?: boolean; last?: number; error?: string };
export type AutomationList = { agents: { id: string; name: string; slug: string }[]; automations: AutomationInfo[]; secret?: string; id?: string };
export type AutomationRequest = { action: 'save'; automation: Omit<Automation, 'id'> & { id?: string } } | { action: 'delete' | 'rotate' | 'run'; id: string };
