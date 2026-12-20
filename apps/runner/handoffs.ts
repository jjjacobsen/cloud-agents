import type { Context } from '@earendil-works/chord/context';
import { defineExtension, defineTool, GenerationTask, hook, type HookApi } from '@earendil-works/pi-durable';
import type { Handoff } from '../../packages/protocol/index.ts';

export type HandoffSend = (runId: string, text: string, signal?: AbortSignal) => Promise<string | undefined>;
type Task = Pick<HookApi, 'conversationId' | 'taskId'>;

export function makeHandoffs(active: (task: Task, ctx: Context) => Promise<{ id: string; handoff: Handoff } | undefined>, send?: HandoffSend) {
  const tool = defineTool({
    name: 'send_handoff',
    description: 'Queue a single concise message to the recipient authorized for this run. Does not wait for a reply.',
    callers: ['model'],
    replay: 'unsafe',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
      required: ['text'],
      additionalProperties: false,
    } as const,
    async execute(args, api, ctx) {
      const run = await active(api, ctx);
      if (!run) throw new Error('This run has no authorized handoff');
      const text = (args as { text: string }).text.trim();
      if (!text) throw new Error('The handoff message is empty');
      ctx.abortSignal?.throwIfAborted();
      const error = send ? await send(run.id, text, ctx.abortSignal) : 'Web server is offline';
      const recipient = run.handoff.name;
      return {
        isError: error !== undefined,
        output: [{ type: 'text', text: error === undefined
          ? `Queued handoff to ${recipient}:\n${text}`
          : `Handoff to ${recipient} was not confirmed: ${error}\nAttempted message:\n${text}` }],
      };
    },
  });
  const extension = defineExtension({
    name: 'cloud-handoffs',
    tools: [tool],
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        const run = await active(api, ctx);
        if (!run) return;
        const { name, reply } = run.handoff;
        const purpose = reply ? 'Return the requested result.' : 'Send a concise, self-contained message for the current request.';
        const content = `This run authorizes one send_handoff call to ${JSON.stringify(name)}. ${purpose} Call send_handoff with only the message text. Never include transcripts or secrets. Do not wait or poll for a reply. Do not call the tool again for this run.`;
        return { messages: [...messages, { role: 'system', content, timestamp: api.now() }] };
      },
    })],
  });
  return { extension, tools: { remove: [tool] } };
}
