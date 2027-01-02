import { contentText } from '@earendil-works/pi-ai/utils/text';
import { AssistantEntry, configure, defineExtension, defineTool, LiveDoc, type AgentChange, type ConversationView, type Harness, type LiveState, type ToolSlot } from '@earendil-works/pi-durable';

import type { ImageRef } from '../../packages/protocol/media.ts';
import type { WorkerActivity } from '../../packages/protocol/index.ts';
import { displayProvider, brokerMessage, isBrokerProvider } from './broker-models.ts';

export const subagentName = 'subagent';
const maxSummary = 4000;
const maxRepeated = 16_384;
const runawaySummary = 'Subagent stopped because the model repeated one character excessively. Retry with a new subagent or continue without it.';
const workerInstructions = 'You are a temporary subagent, not the orchestrator. Do only the assigned work, and do it yourself. If asked to implement a change, make the change instead of returning only a plan. Do not delegate or coordinate other tasks. Return a concise summary of results, changes, and blockers. Do not copy raw tool output.';

export function workerActivity(details: unknown) {
  const activity = details as WorkerActivity | undefined;
  return activity?.task === undefined ? undefined : activity;
}

function latestBash(entries: ConversationView['entries']) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const message = entries[i].model?.[0];
    if (message?.role !== 'assistant' || message.stopReason === 'aborted' || message.stopReason === 'error') continue;
    for (let j = message.content.length - 1; j >= 0; j--) {
      const call = message.content[j];
      if (call.type !== 'toolCall' || call.name !== 'bash' || typeof call.arguments.command !== 'string') continue;
      const command = call.arguments.command.trim();
      const line = command.split(/[\r\n]/, 1)[0].slice(0, 160).trimEnd();
      if (line) return `$ ${line}${line.length < command.length ? '…' : ''}`;
    }
  }
}

function toolLines(entries: ConversationView['entries'], bash: string | undefined, live: ToolSlot[] = []) {
  const tools = new Map<string, string>();
  for (const entry of entries) {
    const message = entry.model?.[0];
    if (message?.role === 'toolResult' && message.toolName !== 'bash') {
      tools.set(message.toolCallId, `${message.toolName.slice(0, 64)}: ${message.isError ? 'failed' : 'done'}`);
    }
  }
  for (const tool of live) {
    if (tool.name !== 'bash' && !tools.has(tool.callId)) tools.set(tool.callId, `${tool.name.slice(0, 64)}: ${tool.status}`);
  }
  const lines = [...tools.values()].slice(bash ? -11 : -12);
  if (bash) lines.push(bash);
  return lines.join('\n');
}

function runawayTask(live: LiveState, previous: LiveState | undefined) {
  const { run, generation } = live;
  if (!run || !generation?.message) return;
  const before = previous?.run?.taskId === run.taskId && previous.generation?.attempt === generation.attempt
    ? previous.generation.message : undefined;
  const repeats = generation.message.content.some((block, index) => {
    if (block.type !== 'text' && block.type !== 'thinking') return false;
    const text = block.type === 'text' ? block.text : block.thinking;
    if (text.length < maxRepeated) return false;
    const prior = before?.content[index];
    const old = block.type === 'text' && prior?.type === 'text' ? prior.text
      : block.type === 'thinking' && prior?.type === 'thinking' ? prior.thinking : undefined;
    if (old === text) return false;
    // Scan the new text plus enough overlap for a repeat split across updates. A character can use two code units.
    const start = old !== undefined && old.length < text.length
      ? Math.max(0, old.length - 2 * (maxRepeated - 1)) : 0;
    let last = '';
    let count = 0;
    for (const character of text.slice(start)) {
      count = character === last ? count + 1 : 1;
      if (count === maxRepeated) return true;
      last = character;
    }
    return false;
  });
  if (repeats) return run.taskId;
}

export function makeSubagents(getHarness: () => Harness, workerModel: () => AgentChange | undefined) {
  return defineExtension({
    name: subagentName,
    tools: [defineTool({
      name: subagentName,
      description: 'Run a self-contained task in a fresh subagent on this VM. The subagent does not get this conversation or parent-only tools. Issue one call per task in the same tool round to run independent tasks in parallel. Returns only a short summary.',
      // Keep delegation on the model tool path so each subagent has its own activity card.
      callers: ['model'],
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', minLength: 1, maxLength: 4000, description: 'Task and all context the subagent needs' },
          label: { type: 'string', minLength: 1, maxLength: 64, description: 'Short title for the task card' },
        },
        required: ['task'],
        additionalProperties: false,
      } as const,
      replay: 'safe',
      async execute(args, api, ctx) {
        const { task, label } = args as { task: string; label?: string };
        const { startedAt } = (await api.getTask(api.taskId, ctx))!;
        const identity = {
          task,
          ...(label === undefined ? {} : { label }),
          ...(startedAt === undefined ? {} : { startedAt }),
        };
        // Save details before setup so a failed or aborted worker keeps its start time.
        await api.details({ ...identity, status: 'running', detail: '', tools: '' }, ctx);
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
        const harness = getHarness();
        const conversation = (await harness.conversation(id, ctx))!;
        const { model, thinkingLevel } = await conversation.agent(ctx);
        const activity = {
          ...identity,
          ...(model && { model: { provider: displayProvider(model.provider), modelId: model.modelId, thinking: thinkingLevel } }),
        };
        const worker = (await api.conversation(id, ctx))!;
        const watch = await conversation.watch(ctx);
        let bash: string | undefined;
        let lastTools: string | undefined;
        let previous: LiveState | undefined;
        let runaway = false;
        async function update({ docs, entries }: ConversationView) {
          const live = docs[LiveDoc.definition.kind] as LiveState;
          const taskId = runaway ? undefined : runawayTask(live, previous);
          previous = live;
          if (taskId !== undefined) {
            runaway = true;
            // Abort the subagent generation, not its owning tool call. Durable settles the submission and records usage.
            runaway = await harness.abortTask(taskId, ctx) === 'marked';
            if (runaway) return;
          }
          bash = latestBash(entries) ?? bash;
          const tools = toolLines(entries, bash, live.tools);
          if (tools === lastTools) return;
          lastTools = tools;
          await api.details({ ...activity, status: 'running', detail: '', tools }, ctx);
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
          const failure = result.status === 'unanswered' && typeof result.detail === 'string' && model && isBrokerProvider(model.provider)
            ? brokerMessage(result.detail.replace(/^Summarization failed: /, '')) : undefined;
          const summary = (text.length > maxSummary ? `${text.slice(0, maxSummary - 1)}…` : text) || failure
            || (result.status === 'unanswered'
              ? runaway && result.reason === 'aborted' ? runawaySummary : `Subagent failed: ${result.reason}`
              : 'Subagent ended without a summary');
          const recent = await conversation.entries({}, 50, undefined, ctx);
          const entries = [...recent.items].reverse();
          const tools = toolLines(entries, latestBash(entries) ?? bash);
          const images = entries.flatMap(entry => {
            const message = entry.model?.[0];
            return message?.role === 'toolResult' && (message.toolName === 'imagegen' || message.toolName === 'publish_image')
              ? (message.details as { images?: ImageRef[] } | undefined)?.images ?? [] : [];
          });
          return {
            output: [{ type: 'text', text: summary }],
            isError: !text,
            details: { ...activity, status: text ? 'done' : 'failed', detail: summary, tools, images },
          };
        } finally {
          await watch.stop();
        }
      },
    })],
  });
}
