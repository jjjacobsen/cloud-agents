import { userInfo } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, type Models } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { calculateContextTokens, estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  CompactionTask,
  configure,
  createRegistry,
  DEFAULT_COMPACTION_POLICY,
  defineExtension,
  defineTool,
  Harness,
  hook,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
  ToolTask,
  type ToolTaskInput,
  type CompactionSettings,
  type ContextView,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type InboxState,
  type LiveState,
  type ModelRef,
} from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { Handoff, HistoryPage, ProviderRequest, RunnerConfig, View } from '../../packages/protocol/index.ts';
import type { ImageRef, Picture } from '../../packages/protocol/media.ts';
import type { RunOptions, RunStats } from '../../packages/protocol/runs.ts';
import { saveAttachments } from './attachments.ts';
import type { HandoffSend } from './handoffs.ts';
import { makeImages, savePicture } from './images.ts';
import type { SkillRequest, SkillResult } from '../../packages/protocol/skills.ts';
import { manageSkills } from './skills.ts';
import { search } from './search.ts';
import { makeCodemodeSandbox } from './codemode.ts';
import { authorize, makeModelSelection, makeRealModels } from './models.ts';
import type { ProviderInteraction } from './providers.ts';
import { makeRunConfig } from './run-config.ts';
import { budgetPrefix, earlyEnd, finishPrefix, makeRuns, Prompt, runText } from './runs.ts';
import { bashLabel } from './tool-label.ts';
import { makeSubagents, subagentName, workerActivity } from './subagents.ts';

export { loadModelConfig } from './models.ts';

const demoModel = { provider: 'faux', modelId: 'faux-1' };
const historyPageSize = 50;

const count = defineTool({
  name: 'sample_count',
  description: 'Count from one to five',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  replay: 'safe',
  async execute(_args, api, { abortSignal }) {
    for (let n = 1; n <= 5; n++) {
      await delay(250, undefined, { signal: abortSignal });
      api.output(`${n}\n`);
    }
    return {};
  },
});

function makeDemoModels() {
  const models = createModels();
  const faux = fauxProvider({
    models: [{ id: demoModel.modelId, contextWindow: 2048, maxTokens: 256 }],
    tokensPerSecond: 12,
    tokenSize: { min: 1, max: 1 },
  });
  models.setProvider({
    ...faux.provider,
    streamSimple(model, request, options) {
      // Derive each reply from stored history, not a script position lost on restart.
      const last = request.messages.findLast(message => message.role !== 'system');
      const instruction = request.messages.at(-1);
      const runInstruction = instruction?.role === 'system' ? contentText(instruction.content) : '';
      const final = runInstruction.startsWith(finishPrefix) || (last?.role === 'user' && contentText(last.content).startsWith(finishPrefix));
      const targeted = runInstruction.startsWith(budgetPrefix);
      const reply = last?.role === 'toolResult'
        ? fauxAssistantMessage(`${last.isError ? 'The sample counter did not finish.' : 'The sample counter finished. It counted from one to five.'}${targeted ? ` No further sample work remains. ${earlyEnd}` : ''}`)
        : final ? fauxAssistantMessage('The sample turn ended.')
        : fauxAssistantMessage([fauxText('I will run the sample counter.'), fauxToolCall(count.name, {})], { stopReason: 'toolUse' });
      faux.setResponses([reply]);
      return faux.provider.streamSimple(model, request, options);
    },
  });
  return models;
}

function realCompactionSettings(models: Models): CompactionSettings {
  const stock = DEFAULT_COMPACTION_POLICY;
  const modelOverrides: Record<string, { backgroundTokens: number }> = {};
  for (const { provider, id, contextWindow } of models.getModels()) {
    // Change only the background trigger. The reserve also sets the summary output limit.
    const backgroundTokens = contextWindow - stock.reserveTokens - 200_000;
    if (backgroundTokens > stock.backgroundTokens) modelOverrides[`${provider}/${id}`] = { backgroundTokens };
  }
  return { modelOverrides };
}

function contextTokens(view: ContextView) {
  // Model usage includes the prompt. Only estimate messages added since that measurement.
  const head = view.head?.id ?? -Infinity;
  let total = 0;
  let start = 0;
  for (let i = view.entries.length - 1; i >= 0 && view.entries[i].id > head; i--) {
    const answer = view.contributions[i].findLast(m => m.role === 'assistant' && calculateContextTokens(m.usage) > 0);
    if (answer?.role !== 'assistant') continue;
    total = calculateContextTokens(answer.usage);
    start = view.messages.lastIndexOf(answer) + 1;
    break;
  }
  for (let i = start; i < view.messages.length; i++) total += estimateMessageTokens(view.messages[i]);
  return total;
}

type BashCalls = Map<string, NonNullable<View['messages'][number]['bash']>>;

function addCommands(calls: BashCalls, entry: EntryRecord) {
  const message = entry.model?.[0];
  if (message?.role !== 'assistant') return;
  for (const call of message.content) {
    if (call.type !== 'toolCall' || call.name !== 'bash') continue;
    const command = call.arguments.command;
    if (typeof command === 'string') calls.set(call.id, { command, label: bashLabel(command) });
  }
}

function entryMessages(entries: readonly EntryRecord[], calls: BashCalls, receipts?: ReadonlyMap<number, RunStats>): View['messages'] {
  const messages: View['messages'] = [];
  for (const entry of entries) {
    const entryId = entry.id;
    const message = entry.model?.[0];
    if (Prompt.is(entry) && message?.role === 'user') {
      const run = receipts?.get(entryId);
      messages.push({ id: `user:${entryId}`, entryId, role: 'user', text: contentText(message.content), author: entry.data.author, images: entry.data.images, ...(run ? { run } : {}) });
    } else if (message?.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error') {
      const text = runText(contentText(message.content));
      if (text) messages.push({ id: `assistant:${entry.byTaskId}`, entryId, role: 'assistant', text, run: receipts?.get(entryId) });
    } else if (message?.role === 'toolResult') {
      let activity = message.toolName === subagentName ? workerActivity(message.details) : undefined;
      if (activity?.status === 'running' && message.isError) {
        activity = { ...activity, status: 'failed', detail: 'Worker stopped before returning a summary' };
      }
      // Durable stamps the result when it settles the call, including errors and aborts.
      if (activity?.startedAt !== undefined) activity = { ...activity, endedAt: message.timestamp };
      const bash = message.toolName === 'bash' ? calls.get(message.toolCallId) : undefined;
      const truncated = ToolResultEntry.is(entry) && entry.data.diagnostics.some(d => d.code === 'truncated');
      const text = activity ? 'Subagent' : `${message.toolName}:${message.isError ? ' failed' : ''}\n${contentText(message.content)}`;
      const images = message.toolName === 'imagegen' || message.toolName === 'publish_image' || activity
        ? (message.details as { images?: ImageRef[] } | undefined)?.images : undefined;
      messages.push({ id: `tool:${message.toolCallId}`, entryId, role: 'tool', text, images, bash, truncated: truncated || undefined, ...(activity ? { activity } : {}) });
    }
  }
  return messages;
}

function makeView({ docs, entries, before }: ConversationView, calls: BashCalls): View {
  const live = docs[LiveDoc.definition.kind] as LiveState;
  const inbox = docs[InboxDoc.definition.kind] as InboxState;
  const messages = entryMessages(entries, calls);
  for (const tool of live.tools ?? []) {
    if (tool.status !== 'done') {
      const activity = tool.name === subagentName ? workerActivity(tool.details) : undefined;
      const text = activity ? 'Subagent' : tool.output ? `${tool.name}: ${tool.status}\n${tool.output}` : `${tool.name}: ${tool.status}`;
      const bash = tool.name === 'bash' ? calls.get(tool.callId) : undefined;
      const truncated = tool.droppedBytes || tool.droppedLines ? true : undefined;
      messages.push({ id: `tool:${tool.callId}`, role: 'tool', text, bash, truncated, ...(activity ? { activity } : {}) });
    }
  }
  if (live.run && live.generation?.message) {
    const text = runText(contentText(live.generation.message.content));
    if (text) messages.push({ id: `assistant:${live.run.taskId}`, role: 'assistant', text });
  }
  const queue = inbox.items.flatMap(item => {
    if (item.mode === 'write' || item.entry?.kind !== Prompt.kind) return [];
    const { author } = item.entry.data as { author: string };
    return [`${author}: ${contentText(item.content)}`];
  });
  const status = live.runFailure || live.compactionFailure ? 'error'
    : live.run || live.compactions?.length ? 'running'
    : messages.length || before !== undefined ? 'finished' : 'idle';
  return { status, messages, firstEntry: entries[0]?.id, hasEarlier: before !== undefined, queue, compacting: Boolean(live.compactions?.length) };
}

export async function openSession(path: string, publish: (view: View) => void, modelConfig: ModelRef | undefined, guest: boolean, initialConfig: RunnerConfig, sendHandoff?: HandoffSend) {
  if (guest && (process.platform !== 'linux' || userInfo().username !== 'cloud-runner')) {
    throw new Error('--guest requires the Linux guest cloud-runner account');
  }
  const model = modelConfig ?? demoModel;
  const models = modelConfig ? await makeRealModels(modelConfig) : makeDemoModels();
  let compaction = modelConfig ? realCompactionSettings(models) : { reserveTokens: 512, keepRecentTokens: 256, backgroundTokens: 768 };
  const { catalog, select } = await makeModelSelection(models, model);
  const providerModels = modelConfig ? models : await makeRealModels();
  const providerCatalog = modelConfig ? catalog : (await makeModelSelection(providerModels, { provider: '', modelId: '' })).catalog;
  const runConfig = makeRunConfig(initialConfig, select);
  const runs = makeRuns(sendHandoff);
  const installed = guest ? await manageSkills({ action: 'list' }) : { skills: [] };
  let skills = 'skills' in installed ? installed.skills : [];
  let repositories: string[] = [];
  const library = defineExtension({
    name: 'cloud-skills',
    sections: [{ key: 'cloud-skills', tag: false, render: () => skills.length
      ? 'When a request matches a skill, read its SKILL.md before acting. Resolve relative paths from its folder. Available skills:\n' +
        skills.map(({ name, description, path }) => `${name}: ${description} (${path})`).join('\n')
      : '' }, {
      key: 'cloud-repositories', tag: false, render: () => repositories.length
        ? 'Additional repositories:\n' + repositories.map(name => '/home/agent/repositories/' + name).join('\n')
        : '',
    }],
  });
  const registry = createRegistry();
  const workspace = guest ? (await import('./tools.ts')).makeGuestTools() : undefined;
  const sandbox = modelConfig && makeCodemodeSandbox(workspace?.connection);
  let harness: Harness | undefined;

  async function closeHarness() {
    try {
      await harness?.close(context);
    } finally {
      await Promise.all([sandbox?.close(), workspace?.connection.close()]);
    }
  }

  try {
    const primary = modelConfig ? makeSubagents(() => harness!, () => runConfig.worker) : defineExtension({
      name: 'sample',
      tools: [count],
      hooks: [hook(CompactionTask, {
        beforeCompact: ({ messages }) => ({
          kind: 'summary',
          summary: `Sample counter session. Earlier tool results: ${messages.filter(message => message.role === 'toolResult').length}.`,
        }),
      })],
    });
    const extensions = [runConfig.extension, runs.handoffs.extension, runs.extension, primary,
      ...(sandbox ? [createCodemodeExtension({ sandbox, models: false })] : []),
      ...(workspace ? [workspace.extension] : []),
      ...(modelConfig && workspace ? [library, search, makeImages(models, () => runConfig.image, workspace)] : []),
    ];
    for (const extension of extensions) registry.install(extension);
    harness = await Harness.open(await openNodeSqliteStorage(path), {
      models,
      registry,
      env: workspace?.env,
      async conversationCreated(tx, conversation) {
        if (conversation.owner || conversation.parent) await configure(tx, conversation.id, { tools: runs.handoffs.tools });
      },
      settings: () => ({
        extensions,
        afterFailedRun: 'continue',
        compaction,
      }),
    }, context);

    const cwd = workspace?.cwd ?? null;
    const root = await harness.root(context, { agent: { model, cwd } });
    await root.configure({ cwd }, context);
    await runConfig.attach(harness, root);
    const watch = await root.watch(context, { min: historyPageSize, max: historyPageSize });
    await runs.attach(harness, root, publishView);
    await runs.preload(watch.value.entries);
    async function commands(entries: readonly EntryRecord[]) {
      const calls: BashCalls = new Map();
      for (const entry of entries) addCommands(calls, entry);
      // A page can start partway through a batch of tool results.
      for (const entry of entries) {
        const result = entry.model?.[0];
        if (result?.role === 'assistant') break;
        if (result?.role !== 'toolResult' || result.toolName !== 'bash' || calls.has(result.toolCallId) || !entry.byTaskId) continue;
        const taskId = entry.byTaskId;
        const assistant = await root.commit(async tx => {
          const task = await tx.task(taskId);
          if (task?.kind !== ToolTask.definition.name) return;
          const input = task.input as ToolTaskInput;
          if (input.kind === 'model') return tx.entry(input.assistant);
        }, context);
        if (assistant) addCommands(calls, assistant);
      }
      return calls;
    }
    let calls = await commands(watch.value.entries);
    let current = makeView(watch.value, calls);
    let usedTokens = contextTokens(await root.context(context));
    let tail = watch.value.entries.at(-1)?.id;
    let run = (watch.value.docs[LiveDoc.definition.kind] as LiveState).run;
    let gitStatus: View['gitStatus'];
    function publishView() {
      const { model, thinkingLevel } = runConfig.orchestrator;
      const { provider, modelId } = model!;
      const contextWindow = models.getModel(provider, modelId)!.contextWindow;
      publish({
        ...current,
        messages: current.messages.map(message => {
          const run = message.entryId && runs.recent.get(message.entryId);
          return run ? { ...message, run } : message;
        }),
        queue: [...current.queue, ...runs.queue.map(({ text }) => text)],
        queueIds: [...current.queue.map(() => null), ...runs.queue.map(({ id }) => id)],
        ...(runs.current ? { run: runs.current } : {}),
        status: runs.failed || current.status === 'error' ? 'error' : runs.current ? 'running' : current.status,
        gitStatus,
        ...(guest && !modelConfig ? { modelRequired: true } : {
          context: { usedTokens, contextWindow, provider, modelId, thinking: thinkingLevel ?? 'Provider default' },
        }),
      });
    }
    let gitCheck = 0;
    async function refreshGit(names?: string[], publishUnchanged = false) {
      if (names) repositories = names;
      const check = ++gitCheck;
      const next = await workspace?.gitStatus();
      const changed = check === gitCheck && next !== gitStatus;
      if (changed) gitStatus = next;
      if (changed || publishUnchanged) publishView();
    }
    await refreshGit(await workspace?.repositoryNames(), true);
    watch.start(async call => {
      if (call.kind !== 'value') return;
      const nextRun = (call.value.docs[LiveDoc.definition.kind] as LiveState).run;
      const finishedTurn = run && (!nextRun || run.first !== nextRun.first);
      run = nextRun;
      const last = call.value.entries.at(-1)?.id;
      if (tail !== last) {
        usedTokens = contextTokens(await root.context(context, { at: last }));
        calls = await commands(call.value.entries);
        tail = last;
      }
      current = makeView(call.value, calls);
      runs.prune(current.firstEntry);
      if (finishedTurn) await refreshGit(undefined, true);
      else publishView();
    });
    void watch.closed.then(end => {
      if (end.kind !== 'failed') return;
      current = { ...makeView(watch.value, calls), status: 'error' };
      publishView();
    });
    await runs.resume();
    harness.resume();

    return {
      catalog: providerCatalog,
      async history(before: number): Promise<HistoryPage> {
        const { items, next } = await root.entries({ maxEntryId: (before - 1) as EntryId }, historyPageSize, undefined, context);
        const entries = items.toReversed();
        return { messages: entryMessages(entries, await commands(entries), await runs.receipts(items)), firstEntry: items.at(-1)?.id, hasEarlier: next !== undefined };
      },
      async authorize(request: ProviderRequest, interaction: ProviderInteraction) {
        await authorize(providerModels, providerCatalog, request, interaction);
        if (modelConfig) compaction = realCompactionSettings(models);
      },
      async skills(request: SkillRequest): Promise<SkillResult> {
        if (!guest) return { error: 'Skills require an agent VM' };
        const result = await manageSkills(request);
        if ('skills' in result) skills = result.skills;
        return result;
      },
      async submit(id: string, author: string, text: string, pictures: Picture[] = [], options?: RunOptions, handoff?: Handoff) {
        const files = pictures.filter(picture => picture.mimeType === 'application/octet-stream');
        if (files.length && !guest) throw new Error('Files require an agent VM');
        if (files.some(file => file.fileName === undefined)) throw new Error('A file name is required');
        await runs.submit(id, author, async () => {
          const visual = pictures.filter(picture => picture.mimeType !== 'application/octet-stream');
          const selected = runConfig.orchestrator.model!;
          if (visual.length && !models.getModel(selected.provider, selected.modelId)?.input.includes('image')) {
            throw new Error('A vision model is required');
          }
          const images = visual.map((picture, index) => savePicture(picture,
            `paste-${index + 1}.${picture.mimeType.slice(6)}`));
          const input = files.length ? [text, await saveAttachments(id, files)].filter(Boolean).join('\n\n') : text;
          const content = visual.length ? [
            ...(input ? [{ type: 'text' as const, text: input }] : []),
            ...visual.map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType })),
          ] : input;
          return { content, images };
        }, options, handoff);
      },
      control: runs.control,
      configure(config: RunnerConfig) {
        runConfig.configure(config);
        if (current.status !== 'running') publishView();
      },
      refreshGit,
      async close() {
        gitCheck++;
        runs.close();
        try {
          await watch.stop();
        } finally {
          await closeHarness();
        }
      },
    };
  } catch (error) {
    runs.close();
    await closeHarness();
    throw error;
  }
}
