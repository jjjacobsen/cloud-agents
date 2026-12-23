import type { Model, ModelCost, ModelCostRates, ThinkingLevelMap } from '@earendil-works/pi-ai';

const providerId = 'opencode-go';
const catalogUrl = 'https://opencode.ai/zen/go/v1/models';
const openAI = 'https://opencode.ai/inference/go/openai/v1';
const anthropic = 'https://opencode.ai/inference/go/anthropic';
const google = 'https://opencode.ai/inference/go/google/v1beta';
// Only protocols dispatched by Pi 1.10.0's OpenCode Go provider. Its Anthropic SDK adds /v1.
const routes = [
  { key: 'chat-completions', api: 'openai-completions', advertised: openAI, baseUrl: openAI },
  { key: 'responses', api: 'openai-responses', advertised: openAI, baseUrl: openAI },
  { key: 'messages', api: 'anthropic-messages', advertised: `${anthropic}/v1`, baseUrl: anthropic },
  { key: 'generate-content', api: 'google-generative-ai', advertised: google, baseUrl: google },
] as const;

type GoModel = Model<(typeof routes)[number]['api']>;
type Rate = { price: number; cache?: { read?: number; write?: number | Record<string, number> } };
type TextRate = Rate & { overrides?: (Partial<Rate> & { when: { context?: { gt?: number } } })[] };
type CatalogModel = {
  id: string;
  name: string;
  type: string;
  recommended_api: string;
  api: Record<string, {
    base_url: string;
    capabilities?: { tools?: { strict?: boolean; updates?: string[] } };
  }>;
  modalities: { input: string[]; output: string[] };
  limit: { context: number; output?: number };
  cost: { text: { input: TextRate; output: TextRate } };
  capabilities: {
    tools: { supported: boolean };
    reasoning: { supported: boolean; effort?: string[]; toggle?: boolean };
    system_updates?: boolean;
    effort_updates?: boolean;
    temperature?: boolean;
  };
};

function rates(input: Rate, output: Rate): ModelCostRates {
  const write = input.cache?.write;
  return {
    input: input.price,
    output: output.price,
    cacheRead: input.cache?.read ?? 0,
    cacheWrite: typeof write === 'object' ? Math.min(...Object.values(write)) : write ?? 0,
  };
}

function modelCost({ input, output }: CatalogModel['cost']['text']): ModelCost {
  const overrides = [...(input.overrides ?? []), ...(output.overrides ?? [])];
  const thresholds = [...new Set(overrides.flatMap(({ when }) => when.context?.gt ?? []))].sort((a, b) => a - b);
  return {
    ...rates(input, output),
    ...(thresholds.length && { tiers: thresholds.map(inputTokensAbove => {
      const inputTier = input.overrides?.find(({ when }) => when.context?.gt === inputTokensAbove);
      const outputTier = output.overrides?.find(({ when }) => when.context?.gt === inputTokensAbove);
      return { inputTokensAbove, ...rates({ ...input, ...inputTier }, { ...output, ...outputTier }) };
    }) }),
  };
}

function thinkingLevels({ effort = [], toggle }: CatalogModel['capabilities']['reasoning']): ThinkingLevelMap {
  const map: ThinkingLevelMap = { off: effort.includes('none') ? 'none' : toggle ? undefined : null };
  for (const level of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const) {
    map[level] = effort.includes(level) || (toggle && !effort.length && level === 'high') ? level : null;
  }
  return map;
}

const modelId = /^[a-z0-9][a-z0-9._-]*$/i;

function toModel(entry: CatalogModel): GoModel | undefined {
  if (entry.type !== 'chat' || !modelId.test(entry.id) || !entry.capabilities.tools.supported
      || !entry.modalities.input.includes('text') || !entry.modalities.output.includes('text')) return;
  const available = routes.filter(route => entry.api[route.key]?.base_url === route.advertised);
  const route = available.find(({ key }) => key === entry.recommended_api) ?? available[0];
  if (!route || !entry.limit.output) return;

  const { reasoning, system_updates, effort_updates, temperature } = entry.capabilities;
  const tools = entry.api[route.key].capabilities?.tools;
  const model = {
    id: entry.id,
    name: entry.name,
    provider: providerId,
    baseUrl: route.baseUrl,
    input: entry.modalities.input.some(value => value.startsWith('image/')) ? ['text', 'image'] : ['text'],
    contextWindow: entry.limit.context,
    maxTokens: entry.limit.output,
    cost: modelCost(entry.cost.text),
    reasoning: reasoning.supported,
    thinkingLevelMap: reasoning.supported ? thinkingLevels(reasoning) : undefined,
  } satisfies Omit<GoModel, 'api'>;

  switch (route.api) {
    case 'openai-completions':
      return { ...model, api: route.api, compat: {
        supportsStore: false,
        maxTokensField: 'max_tokens',
        supportsReasoningEffort: Boolean(reasoning.effort?.length),
        supportsStrictMode: tools?.strict === true,
        supportsMidConvoSystemMessages: system_updates,
        supportsMidConvoToolAdditions: tools?.updates?.includes('add'),
        ...(entry.id.startsWith('deepseek-') && {
          thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true,
        }),
      } };
    case 'openai-responses':
      return { ...model, api: route.api, compat: {
        sessionAffinityFormat: 'openai-nosession',
        supportsStrictMode: tools?.strict,
        supportsMidConvoSystemMessages: system_updates,
        supportsMidConvoEffort: effort_updates,
        supportsAdditionalTools: tools?.updates?.includes('add'),
      } };
    case 'anthropic-messages':
      return { ...model, api: route.api, compat: {
        forceAdaptiveThinking: Boolean(reasoning.effort?.length),
        supportsTemperature: temperature,
        supportsStrictTools: tools?.strict,
        supportsMidConvoSystemMessages: system_updates,
        supportsMidConvoEffort: effort_updates,
        supportsMidConvoToolChanges: tools?.updates?.includes('add'),
      } };
    case 'google-generative-ai':
      return { ...model, api: route.api, compat: { supportsStrictMode: tools?.strict } };
  }
}

export async function openCodeGoModels(signal: AbortSignal) {
  const response = await fetch(catalogUrl, { redirect: 'error', signal });
  if (!response.ok) throw new Error(`OpenCode Go catalog returned HTTP ${response.status}`);
  const { data }: { data: CatalogModel[] } = await response.json();
  return data.map(toModel).filter(model => model !== undefined);
}
