import type { AnyModel, Api, AssistantImages, AssistantMessage, AssistantMessageEvent, ClassifierResult, Message, Model, StreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import { isModelType, type MutableModels, type Provider } from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { classifierErrorResult, imageErrorResult } from '@earendil-works/pi-ai/utils/model-operations';
import { ToolCallArgumentsStream } from '@earendil-works/pi-ai/utils/streaming-json';
import { toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import type { BrokerCall, BrokerCatalog } from '../../packages/protocol/broker.ts';
import { brokerCall, brokerLinkGeneration, brokerOffline } from './broker-link.ts';

export const isBrokerProvider = (id: string) => /^broker-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const limitPrefix = 'Credential broker limit: ';
const requestFailed = 'Credential broker request failed. Check the connection in settings';
export const brokerModelUnavailable = 'Credential broker model is unavailable. Check the connection in settings';

export function brokerLimit(message?: string) {
  return message?.startsWith(limitPrefix) ? message : undefined;
}

export function brokerMessage(message?: string) {
  return message === requestFailed || message === brokerOffline || message === brokerModelUnavailable ? message : brokerLimit(message);
}

function brokerFailure(error: unknown) {
  return (error instanceof Error && brokerMessage(error.message)) || requestFailed;
}

let granted: BrokerCatalog[] = [];
let catalogGeneration = 0;
let pending = Promise.resolve();
const firstCatalog = Promise.withResolvers<void>();
export const brokerCatalogReady = firstCatalog.promise;

export function brokerCatalogAvailable() {
  const current = brokerLinkGeneration();
  return current !== 0 && catalogGeneration === current;
}

export async function brokerResult<T>(call: BrokerCall, signal?: AbortSignal) {
  let result: T | undefined;
  try {
    await brokerCall(call, value => { result = value as T; }, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new Error(brokerFailure(error));
  }
  signal?.throwIfAborted();
  if (result === undefined) throw new Error(requestFailed);
  return result;
}

export function refreshBrokerCatalog(signal: AbortSignal) {
  const refresh = pending.then(async () => {
    signal.throwIfAborted();
    const generation = brokerLinkGeneration();
    const entries = await brokerResult<BrokerCatalog[]>({ op: 'catalog' }, signal);
    if (generation !== brokerLinkGeneration()) throw new Error(brokerOffline);
    if (!Array.isArray(entries)) throw new Error('Invalid credential broker catalog');
    granted = entries;
    catalogGeneration = generation;
    firstCatalog.resolve();
  });
  pending = refresh.catch(() => {});
  return refresh;
}

export function brokerExa() {
  return granted.find(item => item.provider === 'exa')?.id;
}

type TerminalEvent = Extract<AssistantMessageEvent, { type: 'done' | 'error' }>;
type WithoutPartial<T> = T extends { partial: AssistantMessage } ? Omit<T, 'partial'> : T;
type WireEvent = WithoutPartial<AssistantMessageEvent> & { tool?: { id: string; name: string }; redacted?: boolean };

function streamChat(id: string, rawProvider: string, model: Model<Api>, { messages }: TranscriptContext, options?: StreamOptions & { reasoning?: unknown; toolChoice?: unknown }) {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    content: [], stopReason: 'stop', usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  const calls = new Map<number, ToolCallArgumentsStream>();
  const { reasoning, temperature, maxTokens, toolChoice, cacheRetention, signal } = options ?? {};
  const wireOptions = { temperature, maxTokens, cacheRetention,
    reasoning: typeof reasoning === 'string' ? reasoning : undefined,
    toolChoice: toolChoice === 'auto' || toolChoice === 'none' ? toolChoice : undefined,
  };
  // Pi carries the prompt and tool changes in system messages, not separate request fields.
  const context = { messages: messages.flatMap<Message>(message => {
    if (message.role === 'system' && message.toolsAdded) {
      return [{ ...message, toolsAdded: message.toolsAdded.map(toToolDeclaration) }];
    }
    if (message.role === 'assistant') {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return [];
      const { diagnostics: _diagnostics, errorMessage: _errorMessage, ...rest } = message;
      // Replay signatures only for this connection, not for the same model with a VM-local key.
      const provider = rest.provider === model.provider ? rawProvider
        : rest.provider === rawProvider ? `vm-local-${rawProvider}` : rest.provider;
      return [{ ...rest, provider }];
    }
    if (message.role === 'toolResult') {
      const { details: _details, nestedCalls: _nestedCalls, ...rest } = message;
      return [rest];
    }
    return [message];
  }) };
  let terminal: TerminalEvent | undefined;
  void (async () => {
    try {
      await brokerCall({ op: 'chat', id, model: model.id, input: { context, options: wireOptions } }, value => {
        const event = value as WireEvent;
        if (event.type === 'done') {
          terminal = { ...event, message: { ...event.message, provider: model.provider } };
          return;
        }
        if (event.type === 'error') {
          terminal = { ...event, error: { ...event.error, provider: model.provider, errorMessage: event.reason === 'aborted' ? 'Inference canceled' : requestFailed } };
          return;
        }
        if (event.type !== 'start') {
          const i = event.contentIndex;
          const content = partial.content;
          while (content.length < i) content.push({ type: 'text', text: '' });
          const block = content[i];
          switch (event.type) {
            case 'text_start': content[i] = { type: 'text', text: '' }; break;
            case 'text_delta': content[i] = { type: 'text', text: (block?.type === 'text' ? block.text : '') + event.delta }; break;
            case 'text_end': content[i] = { type: 'text', text: event.content }; break;
            case 'thinking_start': content[i] = { type: 'thinking', thinking: '', redacted: event.redacted }; break;
            case 'thinking_delta':
              content[i] = { type: 'thinking', thinking: (block?.type === 'thinking' ? block.thinking : '') + event.delta, redacted: event.redacted };
              break;
            case 'thinking_end': content[i] = { type: 'thinking', thinking: event.content, redacted: event.redacted }; break;
            case 'toolcall_start':
              calls.set(i, new ToolCallArgumentsStream());
              content[i] = { type: 'toolCall', id: event.tool?.id ?? '', name: event.tool?.name ?? '', arguments: {} };
              break;
            case 'toolcall_delta':
              if (block?.type === 'toolCall') {
                if (event.tool) Object.assign(block, event.tool);
                block.arguments = calls.get(i)!.append(event.delta);
              }
              break;
            case 'toolcall_end':
              calls.delete(i);
              content[i] = event.toolCall;
              break;
          }
        }
        stream.push({ ...event, partial });
      }, signal);
      signal?.throwIfAborted();
      if (!terminal) throw new Error('Credential broker returned no final response');
      // Wait for the host to record usage before Durable can act on a tool call.
      stream.push(terminal);
    } catch (error) {
      const reason = signal?.aborted ? 'aborted' : 'error';
      stream.push({ type: 'error', reason, error: { ...partial, content: [], stopReason: reason,
        errorMessage: reason === 'aborted' ? 'Inference canceled' : brokerFailure(error) } });
    } finally {
      stream.end();
    }
  })();
  return stream;
}

function brokerProvider(connection: BrokerCatalog): Provider {
  const { id, name, models, provider } = connection;
  const providerId = 'broker-' + id;
  const entries = (models as AnyModel[]).map(({ headers: _headers, ...model }) => ({ ...model, provider: providerId, baseUrl: 'broker:' }));
  const chat = entries.filter(model => isModelType(model, 'chat'));
  const stream: Provider['stream'] = (model, context, options) => streamChat(id, provider, model, context, options);
  return {
    id: providerId, name,
    auth: { apiKey: { name, async resolve() { return { auth: {}, source: 'Credential broker' }; } } },
    getModels: () => chat,
    getAllModels: () => entries,
    stream, streamSimple: (model, context, options) => streamChat(id, provider, model, context, options),
    generateImages: entries.some(model => isModelType(model, 'image')) ? async (model, context, options) => {
      const { signal, aspectRatio, size } = options ?? {};
      try {
        const result = await brokerResult<AssistantImages>({ op: 'image', id, model: model.id, input: { args: [context, { aspectRatio, size }] } }, signal);
        return { ...result, provider: providerId, ...(result.stopReason === 'error' && { errorMessage: requestFailed }) };
      } catch (error) {
        return imageErrorResult(model, new Error(brokerFailure(error)), signal?.aborted);
      }
    } : undefined,
    classify: entries.some(model => isModelType(model, 'classifier')) ? async (model, context, options) => {
      const { signal, temperature } = options ?? {};
      try {
        const result = await brokerResult<ClassifierResult>({ op: 'classify', id, model: model.id, input: { args: [context, { temperature }] } }, signal);
        return { ...result, provider: providerId, ...(result.stopReason === 'error' && { errorMessage: requestFailed }) };
      } catch (error) {
        return classifierErrorResult(model, new Error(brokerFailure(error)), signal?.aborted);
      }
    } : undefined,
  };
}

export function syncBrokerModels(models: MutableModels) {
  const providers = granted.filter(item => item.provider !== 'exa').map(brokerProvider);
  const ids = new Set(providers.map(provider => provider.id));
  for (const { id } of models.getProviders()) {
    if (isBrokerProvider(id) && !ids.has(id)) models.deleteProvider(id);
  }
  for (const provider of providers) models.setProvider(provider);
  return providers;
}
