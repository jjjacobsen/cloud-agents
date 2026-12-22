import type { Context } from '@earendil-works/chord/context';
import { defineExtension, defineTool, GenerationTask, hook, type HookApi } from '@earendil-works/pi-durable';
import { handoffLimit, type Handoff } from '../../packages/protocol/index.ts';

export type HandoffSend = (runId: string, text: string, signal?: AbortSignal) => Promise<string | undefined>;
type Task = Pick<HookApi, 'conversationId' | 'taskId'>;
const end = 2 * handoffLimit;
export function canSendHandoff(handoff?: Handoff) { return handoff !== undefined && handoff.step < end; }

export function makeHandoffs(active: (task: Task, ctx: Context) => Promise<{ id: string; handoff: Handoff } | undefined>, send?: HandoffSend) {
  const tool = defineTool({
    name: 'send_handoff',
    description: 'Queue a single concise message to the recipient authorized for this run. Does not wait for a reply.',
    callers: ['model'],
    // The web host deduplicates by source agent, run and message, even after delivery.
    replay: 'safe',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
      required: ['text'],
      additionalProperties: false,
    } as const,
    async execute(args, api, ctx) {
      const run = await active(api, ctx);
      if (!run || !canSendHandoff(run.handoff)) throw new Error('This turn has no authorized handoff send');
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
        const { name, step } = run.handoff;
        const agent = JSON.stringify(name);
        const purpose = step === 0 ? 'Send a concise, self-contained request for the work the user wants handed off.'
          : step % 2 ? 'Complete the requested work. Send one concise reply with the result or blocker, not a new request.'
          : 'Use the reply to continue the user\'s task. Send one follow-up only if it is needed to complete the task. Otherwise give the user the result and stop.';
        const content = canSendHandoff(run.handoff)
          ? `This is exchange ${1 + Math.floor(step / 2)} of at most ${handoffLimit} with ${agent}. ${purpose} Call send_handoff with only the message text. Never send transcripts or secrets. Send no more than one message in this run. Do not wait or poll for a reply.`
          : `This is the final reply from ${agent}. Finish the user's task locally and report the outcome or any remaining blocker. Do not send another handoff.`;
        return { messages: [...messages, { role: 'system', content, timestamp: api.now() }] };
      },
    })],
  });
  return { extension, tools: { remove: [tool] } };
}
