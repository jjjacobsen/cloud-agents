import { defineDocFamily, defineEntry, type ConversationId } from '@earendil-works/pi-durable';
import type { AutomationThread } from '../../packages/protocol/index.ts';
import type { RunStats } from '../../packages/protocol/runs.ts';

// Durable allocates numeric conversation IDs. The public UUID is the first submit ID.
export type ThreadRecord = { thread: AutomationThread; conversation: ConversationId; receipt?: RunStats };
export const Thread = defineDocFamily<ThreadRecord, ThreadRecord | null>({
  kind: 'cloud.automation-thread', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', family: true,
  initial(record) {
    if (!record) throw new Error('Unknown automation thread');
    return record;
  },
  checkpointWhen: () => true,
});
export const ThreadIds = defineDocFamily<{ ids: string[] }, null>({
  kind: 'cloud.automation-threads', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', family: true,
  initial: () => ({ ids: [] }), checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});
export const ThreadRequest = defineDocFamily<{ thread: string }, string>({
  kind: 'cloud.thread-request', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', family: true,
  initial: thread => ({ thread }), checkpointWhen: () => true,
});
export const ThreadCard = defineEntry<{ id: string }>('cloud.thread-card');
export const threadIdPattern = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
