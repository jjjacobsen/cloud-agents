import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AnyModel, Model, ModelsStore } from '@earendil-works/pi-ai';
import { getModelType, isModelType, type Provider } from '@earendil-works/pi-ai/models';
import { openRouterCost, openRouterImageCost, type OpenRouterModel } from '@earendil-works/pi-ai/providers/openrouter-api';
import { openCodeGoModels } from './opencode-go.ts';

// Restore provider metadata when the broker restarts and a live catalog is not available yet.
const directory = join(homedir(), '.config/cloud-agents/catalogs');
const file = (id: string) => join(directory, `${id}.json`);
export const modelsStore: ModelsStore = {
  async read(id) {
    try {
      return JSON.parse(await readFile(file(id), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  },
  async write(id, entry) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temp = join(directory, randomUUID());
    await writeFile(temp, JSON.stringify(entry), { mode: 0o600 });
    await rename(temp, file(id));
  },
  async delete(id) { await rm(file(id), { force: true }); },
};

type RouterModel = OpenRouterModel & {
  name: string;
  architecture: { input_modalities: string[]; output_modalities: string[] };
  supported_parameters: string[];
  reasoning?: { supported_efforts?: string[]; mandatory?: boolean };
};

async function openRouterModels(signal: AbortSignal) {
  const baseUrl = 'https://openrouter.ai/api/v1';
  const response = await fetch(`${baseUrl}/models?output_modalities=all`, { signal, redirect: 'error' });
  if (!response.ok) throw new Error(`OpenRouter catalog returned HTTP ${response.status}`);
  const { data }: { data: RouterModel[] } = await response.json();
  const models: AnyModel[] = [];
  for (const entry of data) {
    const { id, name, architecture, supported_parameters, top_provider, reasoning } = entry;
    if (id.endsWith(':batch') || !architecture.input_modalities.includes('text')) continue;
    const input: Model<'openai-completions'>['input'] = architecture.input_modalities.includes('image') ? ['text', 'image'] : ['text'];
    const text = architecture.output_modalities.includes('text');
    if (architecture.output_modalities.includes('image')) {
      models.push({
        provider: 'openrouter', type: 'image', api: text ? 'openrouter-chat-images' : 'openrouter-images',
        baseUrl, id, name, input, output: text ? ['text', 'image'] : ['image'], cost: openRouterImageCost(entry.pricing),
      });
    }
    const contextWindow = top_provider?.context_length || entry.context_length;
    if (!text || !contextWindow || !supported_parameters.includes('tools')) continue;
    const efforts = reasoning?.supported_efforts;
    const levels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    models.push({
      provider: 'openrouter', api: 'openai-completions', baseUrl, id, name, contextWindow,
      maxTokens: Math.min(top_provider?.max_completion_tokens || contextWindow, 131072),
      input,
      reasoning: supported_parameters.includes('reasoning') || Boolean(efforts?.length),
      thinkingLevelMap: efforts?.length ? {
        off: efforts.includes('none') ? 'none' : reasoning?.mandatory ? null : undefined,
        ...Object.fromEntries(levels.map(level => [level, efforts.includes(level) ? level : null])),
      } : undefined,
      cost: openRouterCost(entry.pricing),
      compat: { thinkingFormat: 'openrouter', sendSessionAffinityHeaders: true },
    });
  }
  return models;
}

async function fetchCatalog(id: string, signal: AbortSignal): Promise<AnyModel[]> {
  if (id === 'opencode-go') return openCodeGoModels(signal);
  if (id === 'openrouter') return openRouterModels(signal);
  // Pi publishes provider-specific capability metadata even for providers without a public list.
  const response = await fetch(`https://pi.dev/api/models/providers/${id}?types=chat,image`, { signal, redirect: 'error' });
  if (!response.ok) throw new Error(`Pi catalog returned HTTP ${response.status}`);
  return response.json();
}

export function withLiveCatalog(provider: Provider): Provider {
  const builtins = provider.getAllModels?.() ?? provider.getModels();
  if (provider.refreshModels || !builtins.length) return provider;
  const key = (model: AnyModel) => `${getModelType(model)}:${model.id}`;
  const builtinIds = new Set(builtins.map(key));
  let additions = new Map<string, AnyModel>();
  let all = builtins;
  let chat = provider.getModels();
  return {
    ...provider,
    getModels: () => chat,
    getAllModels: () => all,
    refreshModelsAuth: 'configured',
    async refreshModels({ stored, allowNetwork, publish, signal }) {
      if (!allowNetwork && !stored) return;
      const source = allowNetwork ? await fetchCatalog(provider.id, signal) : stored!.models;
      if (allowNetwork && !source.length) throw new Error('Empty model catalog');
      const next = new Map(additions);
      for (const model of source) {
        if (model.provider !== provider.id || builtinIds.has(key(model)) || model.headers) continue;
        // Catalogs supply metadata, never new destinations for credentials.
        if (!builtins.some(item => item.api === model.api && item.baseUrl === model.baseUrl && getModelType(item) === getModelType(model))) continue;
        if (!model.id || !model.cost || !model.input?.includes('text')) continue;
        if (isModelType(model, 'chat') && (!model.contextWindow || !model.maxTokens)) continue;
        next.set(key(model), model);
      }
      const models = [...next.values()];
      await publish({
        persist: allowNetwork ? { models, checkedAt: Date.now() } : undefined,
        update() {
          additions = next;
          all = [...builtins, ...models];
          chat = all.filter(model => isModelType(model, 'chat'));
        },
      });
    },
  };
}
