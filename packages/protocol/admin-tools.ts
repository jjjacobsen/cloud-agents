import type { Automation, RunOptions } from './runs.ts';

export type AutomationFields = Pick<Automation, 'name' | 'prompt' | 'trigger' | 'cron' | 'timezone' | 'fresh'> & {
  enabled?: boolean;
  at?: string;
  options?: RunOptions;
};

export type AdminToolRequest =
  | { action: 'instructions'; mode: 'append' | 'replace'; instructions: string }
  | { action: 'list' }
  | { action: 'create'; fields: AutomationFields }
  | { action: 'update'; id: string; fields: Partial<AutomationFields> }
  | { action: 'delete'; id: string };

export type AutomationSummary = Omit<AutomationFields, 'prompt' | 'enabled' | 'options'> & {
  id: string; enabled: boolean; pending: number; triggered?: boolean; last?: number; options?: Omit<RunOptions, 'finalPrompt'>;
};
export type AdminToolResult = { error: string } | { message: string } | { automations: AutomationSummary[] };
