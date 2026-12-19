import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AssistantEntry, configure, defineExtension, defineTool, LiveDoc, type AgentChange, type ConversationView, type Harness, type LiveState } from '@earendil-works/pi-durable';

import type { WorkerActivity } from '../../packages/protocol/index.ts';

export const subagentName = 'subagent';
const maxSummary = 4000;
const workerInstructions = 'You are a temporary worker, not the orchestrator. Do only the assigned work, and do it yourself. If asked to implement a change, make the change instead of returning only a plan. Do not delegate or coordinate other tasks. Return a concise summary of results, changes, and blockers. Do not copy raw tool output.';

export function workerActivity(details: unknown) {
  const activity = details as WorkerActivity | undefined;
  return activity?.task === undefined ? undefined : activity;
}

function completedTools(entries: ConversationView['entries']) {
  const tools = new Map<string, string>();
  for (const entry of entries) {
    const message = entry.model?.[0];
    if (message?.role === 'toolResult') tools.set(message.toolCallId, `${message.toolName.slice(0, 64)}: ${message.isError ? 'failed' : 'done'}`);
  }
  return tools;
}

function toolLines(tools: Map<string, string>) {
  return [...tools.values()].slice(-12).join('\n');
}

function progress({ docs, entries }: ConversationView) {
  const live = docs[LiveDoc.definition.kind] as LiveState;
  const tools = completedTools(entries);
  for (const tool of live.tools ?? []) {
    if (!tools.has(tool.callId)) tools.set(tool.callId, `${tool.name.slice(0, 64)}: ${tool.status}`);
  }
  return toolLines(tools);
}

export function makeSubagents(getHarness: () => Harness, workerModel: () => AgentChange | undefined) {
  return defineExtension({
    name: subagentName,
    tools: [defineTool({
      name: subagentName,
      description: 'Run a self-contained task in a fresh worker with the same instructions and tools. Issue one call per task in the same tool round to run independent tasks in parallel. Returns only a short summary.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', minLength: 1, maxLength: 4000, description: 'Task and all context the worker needs' },
          label: { type: 'string', minLength: 1, maxLength: 64, description: 'Short title for the task card' },
        },
        required: ['task'],
        additionalProperties: false,
      } as const,
      replay: 'safe',
      async execute(args, api, ctx) {
        const { task, label } = args as { task: string; label?: string };
        const parent = await api.agent(ctx);
        const extensions = parent.extensions.filter(extension => extension.name !== subagentName);
        // Reuse this call's child and submission after a restart.
        const id = await api.commit(async tx => {
          const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
          if (existing) return existing.id;
          const child = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
          await configure(tx, child.id, {
            ...workerModel(),
            extensions,
            instructions: parent.instructions ? `${parent.instructions}\n\n${workerInstructions}` : workerInstructions,
          });
          return child.id;
        }, ctx);
        const conversation = (await getHarness().conversation(id, ctx))!;
        const { model, thinkingLevel } = await conversation.agent(ctx);
        const activity = {
          task,
          ...(label === undefined ? {} : { label }),
          ...(model && { model: { provider: model.provider, modelId: model.modelId, thinking: thinkingLevel } }),
        };
        const worker = (await api.conversation(id, ctx))!;
        const watch = await conversation.watch(ctx);
        let detail = '';
        async function update(view: ConversationView) {
          const next = progress(view) || 'Working';
          if (next === detail) return;
          detail = next;
          await api.details({ ...activity, status: 'running', detail }, ctx);
        }
        try {
          await update(watch.value);
          watch.start(async call => {
            if (call.kind === 'value') await update(call.value);
          });
          const submission = await worker.submit({ type: 'input', content: task, requestId: `subagent:${api.taskId}` }, ctx);
          const result = await submission.wait(ctx);
          const answer = result.status === 'done' && result.type === 'input'
            ? (await api.commit(tx => tx.entry(AssistantEntry, result.answer), ctx))?.model?.[0]
            : undefined;
          const text = answer?.role === 'assistant' ? contentText(answer.content).trim() : '';
          const summary = (text.length > maxSummary ? `${text.slice(0, maxSummary - 1)}…` : text)
            || (result.status === 'unanswered' ? `Worker failed: ${result.reason}` : 'Worker ended without a summary');
          const recent = await conversation.entries({}, 50, undefined, ctx);
          const tools = toolLines(completedTools([...recent.items].reverse()));
          return {
            output: [{ type: 'text', text: summary }],
            isError: !text,
            details: { ...activity, status: text ? 'done' : 'failed', detail: tools ? `${tools}\n\n${summary}` : summary },
          };
        } finally {
          await watch.stop();
        }
      },
    })],
  });
}
