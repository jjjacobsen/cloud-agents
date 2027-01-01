import { copyJson } from '@earendil-works/chord/json';
import type { ClassifierContext } from '@earendil-works/pi-ai';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import type { ClassifierChoice } from '../../packages/protocol/index.ts';
import { brokerMessage, isBrokerProvider } from './broker-models.ts';

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;

function record<T extends object>(properties: T) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } as const;
}

function question(type: string, criteria: object) {
  return record({ type: { const: type }, instructions: text, criteria });
}

export function makeClassifier(choice: () => ClassifierChoice | undefined) {
  return defineExtension({
    name: 'cloud-classifier',
    tools: [defineTool({
      name: 'classify',
      description: 'Ask one or more structured questions about shared state with the classifier selected in agent settings. Use choice for labels, score for ordered levels (lowest first), and bool for the probability of true. Returns answers by question ID.',
      callers: ['tools'],
      replay: 'unsafe',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'object', additionalProperties: true, description: 'Relevant facts and content for the questions' },
          questions: {
            type: 'object', minProperties: 1,
            additionalProperties: { oneOf: [
              question('choice', { type: 'object', minProperties: 1, additionalProperties: text }),
              question('score', { type: 'array', minItems: 1, items: text }),
              question('bool', record({ true: text, false: text })),
            ] },
          },
          images: { type: 'array', items: record({ type: { const: 'image' }, data: text, mimeType: text }) },
        },
        required: ['state', 'questions'],
        additionalProperties: false,
      } as const,
      structuredOutputSchema: record({
        answers: { type: 'object', additionalProperties: { oneOf: [
          record({ type: { const: 'choice' }, choice: text, probabilities: { type: 'object', additionalProperties: number }, confidence: number }),
          record({ type: { const: 'score' }, score: number, confidence: number }),
          record({ type: { const: 'bool' }, probability: number }),
        ] } },
      }),
      async execute(args, { models }, ctx) {
        const selected = choice();
        if (!selected) throw new Error('Select a classifier model in agent settings first');
        const { provider, modelId } = selected;
        const timeout = AbortSignal.timeout(60_000);
        const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
        const model = (await models.getAvailableOfType('classifier', provider, { signal })).find(item => item.id === modelId);
        if (!model || !models.getProvider(provider)?.classify) throw new Error(`Classifier model unavailable: ${provider}/${modelId}`);
        const result = await models.classify(model, args as ClassifierContext, { signal, telemetry: ctx.telemetry, maxRetries: 0 });
        ctx.abortSignal?.throwIfAborted();
        if (result.stopReason !== 'stop') {
          const brokerError = isBrokerProvider(provider) && brokerMessage(result.errorMessage);
          return {
            output: [{ type: 'text', text: timeout.aborted ? 'Classifier request timed out' : brokerError || 'Classifier provider returned an error' }],
            isError: true,
            usage: result.usage,
          };
        }
        return {
          output: [{ type: 'text', text: 'Classification complete' }],
          structuredOutput: copyJson({ answers: result.answers }),
          usage: result.usage,
        };
      },
    })],
  });
}
