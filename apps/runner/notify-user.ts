import type { Context } from '@earendil-works/chord/context';
import { defineTool, type ToolExecutionApi } from '@earendil-works/pi-durable';

const maxLength = 180;

export function makeNotifyUser(save: (api: ToolExecutionApi, ctx: Context, message: string) => Promise<void>) {
  return defineTool({
    name: 'notify_user',
    description: 'Set one custom notification for when this automation ends. Call only if the result needs the user’s attention. Use a short, single-line message safe to show on a lock screen. Do not include secrets, personal data, or raw output. Leave details in the chat.',
    callers: ['model'],
    replay: 'safe',
    parameters: {
      type: 'object', additionalProperties: false, required: ['message'],
      properties: { message: { type: 'string', minLength: 1, maxLength } },
    } as const,
    async execute({ message }, api, ctx) {
      const text = message.trim();
      if (!text || message.length > maxLength || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(message)) {
        throw new Error(`Use a nonblank, single-line message with at most ${maxLength} characters`);
      }
      await save(api, ctx, text);
      return { output: [{ type: 'text', text: `Notification set for the end of this run: ${text}` }] };
    },
  });
}
