import type { ApiKeyCredential, Model } from '@earendil-works/pi-ai';
import * as completions from '@earendil-works/pi-ai/api/openai-completions';
import { createProvider, type MutableModels } from '@earendil-works/pi-ai/models';
import { localProviderId, type LocalProviderRequest } from '../../packages/protocol/index.ts';
import type { AgentCredentials } from './providers.ts';

export class LocalModelsError extends Error {}

const defaultContext = 32_768;
const noKey = 'local-no-key';
type LocalModel = { id: string; contextWindow: number };
type LocalCredential = ApiKeyCredential & {
  local: { baseUrl: string; modelId?: string; contextWindow?: number; models: LocalModel[] };
};

function parseBaseUrl(input: string) {
  const text = input.trim();
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (!url || !/^https?:\/\//i.test(text) || /[?#\\\s]/.test(text) || url.username || url.password) {
    throw new LocalModelsError('Enter an HTTP or HTTPS base URL without credentials, a query or a fragment');
  }
  return url.href.replace(/\/+$/, '');
}

function tokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1024;
}

async function discover(baseUrl: string, key: string | undefined, fallback: number, signal: AbortSignal) {
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      headers: key ? { Authorization: `Bearer ${key}` } : undefined,
      redirect: 'manual', signal: waiting,
    });
  } catch {
    throw new LocalModelsError(waiting.aborted ? 'Model discovery timed out or was cancelled' : 'Cannot reach the endpoint from the runner. Check its address and network access');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status >= 300 && response.status < 400) throw new LocalModelsError('The model endpoint redirected. Enter the final base URL');
    if (response.status === 401 || response.status === 403) throw new LocalModelsError('The model endpoint denied access. Check the API key');
    if (response.status === 404) throw new LocalModelsError('Model discovery returned HTTP 404. Check the base URL, including /v1');
    throw new LocalModelsError(`Model discovery returned HTTP ${response.status}`);
  }
  const result = await response.json().catch(() => {
    throw new LocalModelsError(waiting.aborted ? 'Model discovery timed out or was cancelled' : 'The model endpoint did not return valid JSON');
  }) as { data?: { id?: unknown; max_model_len?: unknown; context_length?: unknown }[] } | null;
  if (!Array.isArray(result?.data)) throw new LocalModelsError('The endpoint did not return an OpenAI model list');
  const models = new Map<string, LocalModel>();
  for (const entry of result.data) {
    if (typeof entry?.id !== 'string' || !entry.id.trim()) continue;
    const { id, max_model_len, context_length } = entry;
    models.set(id, { id, contextWindow: tokenCount(max_model_len) ? max_model_len : tokenCount(context_length) ? context_length : fallback });
  }
  if (!models.size) throw new LocalModelsError('The endpoint did not list any models');
  return [...models.values()];
}

function register(models: MutableModels, config: LocalCredential['local']) {
  const { baseUrl } = config;
  const chatUrl = `${baseUrl}/chat/completions`;
  const fetchChat: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== chatUrl) throw new Error('Local chat endpoint changed. Retry the request');
    const response = await fetch(input, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new Error('Local chat endpoint redirected. Enter the final base URL');
    }
    return response;
  };
  const chat: Model<'openai-completions'>[] = config.models.map(({ id, contextWindow }) => ({
    id, name: id, provider: localProviderId, api: 'openai-completions', baseUrl,
    input: ['text'], reasoning: false, contextWindow, maxTokens: Math.min(4096, Math.floor(contextWindow / 4)),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false, maxTokensField: 'max_tokens' },
  }));
  models.setProvider(createProvider({
    id: localProviderId, name: 'Local OpenAI-compatible', baseUrl, models: chat,
    auth: { apiKey: {
      name: 'Local endpoint',
      async resolve({ credential }) {
        if ((credential as LocalCredential | undefined)?.local?.baseUrl !== baseUrl) return;
        // The OpenAI SDK needs a client key even when the request has no Authorization header.
        return { auth: credential?.key ? { apiKey: credential.key } : { apiKey: noKey, headers: { Authorization: null } } };
      },
    } },
    api: {
      stream: (model, context, options) => completions.stream(model as Model<'openai-completions'>, context, { ...options, fetch: fetchChat }),
      streamSimple: (model, context, options) => completions.streamSimple(model as Model<'openai-completions'>, context, { ...options, fetch: fetchChat }),
    },
  }));
}

export async function makeLocalModels(models: MutableModels, credentials: AgentCredentials) {
  let current = await credentials.read(localProviderId) as LocalCredential | undefined;
  if (current) register(models, current.local);
  return {
    get info() {
      if (!current) return;
      const { baseUrl, contextWindow, modelId } = current.local;
      return { baseUrl, contextWindow, modelId, hasKey: Boolean(current.key) };
    },
    async manage(request: LocalProviderRequest, signal: AbortSignal) {
      if (request.method === 'local-remove') {
        await models.logout(localProviderId, { signal });
        models.deleteProvider(localProviderId);
        current = undefined;
        return 'Local endpoint removed';
      }
      const baseUrl = parseBaseUrl(request.baseUrl);
      const { contextWindow } = request;
      if (contextWindow !== undefined && !tokenCount(contextWindow)) throw new LocalModelsError('Enter a context length of at least 1024 tokens');
      const enteredKey = request.key?.trim();
      if (enteredKey && /[^!-~]/.test(enteredKey)) throw new LocalModelsError('Enter a valid API key');
      const key = request.key === null ? undefined : enteredKey || (baseUrl === current?.local.baseUrl ? current.key : undefined);
      const modelId = request.modelId?.trim() || undefined;
      const list = modelId ? [{ id: modelId, contextWindow: contextWindow ?? defaultContext }]
        : await discover(baseUrl, key, contextWindow ?? defaultContext, signal);
      const next: LocalCredential = { type: 'api_key', key, local: { baseUrl, contextWindow, modelId, models: list } };
      await credentials.modify(localProviderId, async () => next, { signal });
      register(models, next.local);
      current = next;
      if (modelId) return 'Saved local endpoint and model without discovery';
      return `Saved local endpoint. Found ${list.length} ${list.length === 1 ? 'model' : 'models'}`;
    },
  };
}
