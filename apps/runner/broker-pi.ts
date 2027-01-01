import { randomUUID } from 'node:crypto';
import type {
  AnyModel, Api, AssistantMessage, ClassifierContext, Context, CredentialStore, FetchFunction, ImagesContext, Model, Usage,
} from '@earendil-works/pi-ai';
import { createModels, isModelType } from '@earendil-works/pi-ai/models';
import { CACHE_RETENTIONS, THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { openaiCodexProvider } from '@earendil-works/pi-ai/providers/openai-codex';
import { opencodeGoProvider } from '@earendil-works/pi-ai/providers/opencode-go';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { typesafeProvider } from '@earendil-works/pi-ai/providers/typesafe';
import { vercelAIGatewayProvider } from '@earendil-works/pi-ai/providers/vercel-ai-gateway';
import type { BrokerCall, BrokerProvider } from '../../packages/protocol/broker.ts';
import type { ProviderRequest } from '../../packages/protocol/index.ts';
import { modelsStore, withLiveCatalog } from './catalog.ts';
import { loginProvider, type ProviderInteraction } from './broker-login.ts';

const factories = {
  'openai-codex': openaiCodexProvider,
  'opencode-go': opencodeGoProvider,
  'openrouter': openrouterProvider,
  'typesafe': typesafeProvider,
  'vercel-ai-gateway': vercelAIGatewayProvider,
};

function publicModel(model: AnyModel) {
  const { id, name, api, provider, type, input, inputLimits, cost } = model;
  const common = { id, name, api, provider, type, input, inputLimits, cost };
  if (isModelType(model, 'chat')) {
    const { reasoning, thinkingLevelMap, contextWindow, maxTokens, promptCache } = model;
    return { ...common, reasoning, thinkingLevelMap, contextWindow, maxTokens, promptCache };
  }
  if (isModelType(model, 'image')) return { ...common, output: model.output };
  return { ...common, contextWindow: model.contextWindow };
}

function inferenceFetch(model: AnyModel, start: () => void): FetchFunction {
  const base = new URL(model.baseUrl);
  const prefix = `${base.pathname.replace(/\/+$/, '')}/`;
  return (input, init) => {
    const url = new URL(typeof input === 'object' && 'url' in input ? input.url : input);
    if (url.origin !== base.origin || url.protocol !== 'https:' || !url.pathname.startsWith(prefix) || url.username || url.password) {
      throw new Error('Invalid inference destination');
    }
    start();
    return fetch(input, { ...init, redirect: 'error' });
  };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid inference input');
  return value as Record<string, unknown>;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[]): T | undefined {
  return choices.find(choice => choice === value);
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function chatContext(input: unknown, model: Model<Api>): Context {
  const { messages } = record(input);
  if (!Array.isArray(messages)) throw new Error('Invalid transcript');
  if (model.api !== 'openai-codex-responses' && model.api !== 'openai-responses') return { messages };
  return { messages: (messages as Context['messages']).map(message => {
    if (message.role !== 'assistant' || message.api !== model.api || message.provider !== model.provider || message.model !== model.id) return message;
    return { ...message, content: message.content.map(block => {
      if (block.type !== 'thinking' || !block.thinkingSignature) return block;
      // Pi replays this JSON directly as a Responses input item. Only allow reasoning data.
      const item = record(JSON.parse(block.thinkingSignature));
      if (item.type !== 'reasoning' || typeof item.id !== 'string') throw new Error('Invalid reasoning signature');
      const parts = (value: unknown, type: string) => Array.isArray(value) ? value.map(part => {
        const { text } = record(part);
        if (typeof text !== 'string') throw new Error('Invalid reasoning signature');
        return { type, text };
      }) : undefined;
      return { ...block, thinkingSignature: JSON.stringify({
        type: 'reasoning', id: item.id, summary: parts(item.summary, 'summary_text') ?? [],
        content: parts(item.content, 'reasoning_text'),
        encrypted_content: typeof item.encrypted_content === 'string' ? item.encrypted_content : undefined,
        status: oneOf(item.status, ['in_progress', 'completed', 'incomplete'] as const),
      }) };
    }) };
  }) };
}

function meter(model: AnyModel, started: boolean, complete = false, usage?: Usage) {
  const tokens = Math.max(0, finite(usage?.totalTokens) ?? 0);
  const total = finite(usage?.cost.total);
  // Pi's Jev catalog has zero rates. TypeSafe bills all input, including cached tokens, not output.
  // https://docs.typesafe.ai/models
  if (model.provider === 'typesafe' && model.id === 'jev-latest' && usage && !usage.cost.totalFromProvider && total === 0) {
    const input = usage.input + usage.cacheRead + usage.cacheWrite;
    if (input > 0) return { tokens, cost: input * 0.042 / 1_000_000 };
  }
  // Pi initializes usage to zero and substitutes zero for unknown catalog rates.
  // Only upstream billing or a known free model can confirm a zero-cost request.
  const free = model.provider === 'openrouter' && model.id.endsWith(':free');
  const known = total !== undefined && total >= 0
    && (usage?.cost.totalFromProvider || (complete && tokens > 0 && (total > 0 || free)));
  return { tokens, cost: !started ? 0 : known ? total : NaN };
}

function publicUsage(usage: Usage): Usage {
  const { input, output, cacheRead, cacheWrite, total, totalFromProvider } = usage.cost;
  return { ...usage, cost: {
    input: finite(input) ?? 0, output: finite(output) ?? 0, cacheRead: finite(cacheRead) ?? 0,
    cacheWrite: finite(cacheWrite) ?? 0, total: finite(total) ?? 0, totalFromProvider,
  } };
}

function publicMessage(message: AssistantMessage) {
  const { diagnostics: _diagnostics, rawStopReason: _rawStopReason, deferred: _deferred, responseId: _responseId,
    errorMessage: _errorMessage, ...result } = message;
  return { ...result, usage: publicUsage(message.usage), errorMessage: inferenceError(message.stopReason) };
}

function inferenceError(reason: string) {
  if (reason === 'aborted') return 'Inference canceled';
  if (reason === 'error') return 'Provider request failed';
}

export function makeBrokerPi(provider: BrokerProvider, credentials: CredentialStore) {
  if (!Object.hasOwn(factories, provider) || provider === 'exa') throw new Error('Unsupported Pi provider');
  const native = withLiveCatalog(factories[provider]());
  const models = createModels({ credentials, modelsStore, authContext: { env: async () => undefined, fileExists: async () => false } });
  models.setProvider(native);
  const available = (model: AnyModel) => !model.id.endsWith(':batch');

  return {
    async login(request: ProviderRequest, interaction: ProviderInteraction) {
      const allowed = request.method === 'oauth' ? native.auth.oauth?.login : native.auth.apiKey?.login;
      if (request.provider !== provider || !allowed) throw new Error('Unsupported provider sign-in');
      await loginProvider(models, request, interaction);
    },
    async restore() {
      await models.refresh({ providers: [provider], allowNetwork: false });
    },
    async authenticate() {
      if (!await models.getAuth(provider, { signal: AbortSignal.timeout(15_000) })) throw new Error('Provider not configured');
    },
    async refresh(signal: AbortSignal) {
      signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      try {
        // Even static providers must resolve stored auth so Pi can rotate expired OAuth tokens.
        if (!(await models.getAuth(provider, { signal }))) throw new Error('Provider not configured');
        const { errors, aborted } = await models.refresh({ providers: [provider], force: true, signal });
        if (aborted || errors.has(provider)) throw new Error('Catalog refresh failed');
      } catch {
        throw new Error(signal.aborted ? 'Provider refresh canceled or timed out' : 'Could not refresh provider');
      }
    },
    catalog(): unknown[] {
      return models.getAllModels(provider).filter(available).map(publicModel);
    },
    supports(op: string, id: string) {
      if (op !== 'chat' && op !== 'image' && op !== 'classify') return false;
      const model = models.getModelOfType(op === 'classify' ? 'classifier' : op, provider, id);
      return Boolean(model && available(model));
    },
    async invoke(call: BrokerCall, emit: (value: unknown) => void, signal: AbortSignal) {
      if (call.op !== 'chat' && call.op !== 'image' && call.op !== 'classify') throw new Error('Unsupported Pi operation');
      if (signal.aborted) throw new Error('Inference canceled');
      const model = models.getModelOfType(call.op === 'classify' ? 'classifier' : call.op, provider, call.model);
      if (!model || !available(model)) throw new Error('Model is not in the provider catalog');
      const input = record(call.input);
      let started = false;
      const request = { signal, maxRetries: 0, fetch: inferenceFetch(model, () => {
        signal.throwIfAborted();
        if (started) throw new Error('Provider inference cannot be retried');
        started = true;
      }) };
      try {
        if (isModelType(model, 'chat')) {
          const context = chatContext(input.context, model);
          const options = record(input.options ?? {});
          const maxTokens = finite(options.maxTokens);
          // Never reuse process-wide Pi continuation or affinity state across VMs.
          const stream = models.streamSimple(model, context, {
            ...request,
            transport: 'sse',
            disableContinuation: true,
            // The native OpenCode Go adapter requires this to set its routing header.
            sessionId: provider === 'opencode-go' ? call.sessionId ?? randomUUID() : undefined,
            reasoning: oneOf(options.reasoning, THINKING_LEVELS),
            toolChoice: oneOf(options.toolChoice, ['auto', 'none'] as const),
            cacheRetention: oneOf(options.cacheRetention, CACHE_RETENTIONS),
            temperature: finite(options.temperature),
            maxTokens: maxTokens === undefined ? undefined : Math.max(1, Math.min(Math.floor(maxTokens), model.maxTokens)),
          });
          for await (const event of stream) {
            if (event.type === 'done') {
              if (event.reason === 'deferred') throw new Error('Unexpected deferred inference');
              emit({ ...event, message: publicMessage(event.message) });
            } else if (event.type === 'error') {
              emit({ ...event, error: publicMessage(event.error) });
            } else {
              const { partial: _partial, ...update } = event;
              const block = 'contentIndex' in event ? event.partial.content[event.contentIndex] : undefined;
              emit({ ...update,
                ...((event.type === 'toolcall_start' || event.type === 'toolcall_delta') && block?.type === 'toolCall'
                  ? { tool: { id: block.id, name: block.name } } : {}),
                ...(block?.type === 'thinking' && block.redacted ? { redacted: true } : {}),
              });
            }
          }
          const { stopReason, usage } = await stream.result();
          return meter(model, started, stopReason === 'stop' || stopReason === 'length' || stopReason === 'toolUse', usage);
        }
        if (!Array.isArray(input.args) || input.args.length < 1 || input.args.length > 2) throw new Error('Invalid inference arguments');
        const context = record(input.args[0]);
        const options = record(input.args[1] ?? {});
        if (isModelType(model, 'image')) {
          if (!Array.isArray(context.input)) throw new Error('Invalid image input');
          const result = await models.generateImages(model, { input: context.input as ImagesContext['input'] }, {
            ...request,
            aspectRatio: typeof options.aspectRatio === 'string' ? options.aspectRatio : undefined,
            size: typeof options.size === 'string' ? options.size : undefined,
          });
          const { responseId: _responseId, usage, ...output } = result;
          emit({ ...output, usage: usage && publicUsage(usage), errorMessage: inferenceError(result.stopReason) });
          return meter(model, started, result.stopReason === 'stop', usage);
        }
        const result = await models.classify(model, {
          state: record(context.state) as ClassifierContext['state'],
          questions: record(context.questions) as ClassifierContext['questions'],
          images: context.images as ClassifierContext['images'],
        }, { ...request, temperature: finite(options.temperature) });
        const { responseId: _responseId, usage, ...output } = result;
        emit({ ...output, usage: usage && publicUsage(usage), errorMessage: inferenceError(result.stopReason) });
        return meter(model, started, result.stopReason === 'stop', usage);
      } catch {
        // Pi and SDK errors may include authorization headers or raw upstream responses.
        // Preserve the unknown-cost marker if an outbound call failed after dispatch.
        if (started) return meter(model, started);
        throw new Error(signal.aborted ? 'Inference canceled' : 'Provider request failed');
      }
    },
  };
}
