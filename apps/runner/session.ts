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
  GenerationTask,
  Harness,
  hook,
  InboxDoc,
  LiveDoc,
  ToolResultEntry,
  ToolTask,
  type ToolTaskInput,
  type CompactionSettings,
  type ContextView,
  type Conversation,
  type ConversationView,
  type EntryId,
  type EntryRecord,
  type InboxState,
  type LiveState,
  type ModelRef,
  type TaskId,
} from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { guideFeedback } from './feedback.ts';
import { localProviderId, type FeedbackRequest, type AuthorizationRequest, type Handoff, type HistoryPage, type RunnerConfig, type ThreadSpec, type View } from '../../packages/protocol/index.ts';
import type { ImageRef, Picture } from '../../packages/protocol/media.ts';
import type { AutomationNotification, RunOptions, RunStats } from '../../packages/protocol/runs.ts';
import { attachmentNames, saveAttachments } from './attachments.ts';
import { brokerCatalogReady, brokerExa, brokerMessage, brokerModelUnavailable, isBrokerProvider, refreshBrokerCatalog } from './broker-models.ts';
import { makeClassifier } from './classifier.ts';
import type { HandoffSend } from './handoffs.ts';
import type { AdminSend } from './admin-tools.ts';
import { makeImages, savePicture } from './images.ts';
import type { SkillRequest, SkillResult } from '../../packages/protocol/skills.ts';
import { makeSkillInstaller, manageSkills } from './skills.ts';
import { search } from './search.ts';
import { makeCodemodeSandbox } from './codemode.ts';
import { authorize, CredentialDisconnectError, disconnectCredential, makeModelSelection, makeRealModels, updateBrokerCatalog, updateLocalCatalog } from './models.ts';
import { LocalModelsError } from './local-models.ts';
import type { ProviderInteraction } from './providers.ts';
import { makeMcp } from './mcp.ts';
import { makeRunConfig } from './run-config.ts';
import { budgetPrefix, earlyEnd, finishPrefix, makeRuns, Prompt, runText, type CompletionFor, type FinishedRun } from './runs.ts';
import { ThreadCard, threadIdPattern, type ThreadRecord } from './threads.ts';
import { bashLabel } from './tool-label.ts';
import { makeSubagents, subagentName, workerActivity } from './subagents.ts';

export { loadModelConfig } from './models.ts';

const demoModel = { provider: 'faux', modelId: 'faux-1' };
const historyPageSize = 50;

function feedbackContext(messages: View['messages'], instructions: string) {
  const recent = messages.filter(row => !row.thread && (row.role === 'assistant' || row.role === 'user')).slice(-8);
  const chat = recent.map(row => row.role + ': ' + row.text).join('\n').slice(-12000);
  const environments = instructions.split('\n').filter(line => /https?:\/\/|\b(?:demo|staging|stage|dev|preview)\b/i.test(line));
  return 'Recent main chat:\n' + chat + '\nEnvironment references:\n' + environments.join('\n').slice(-5000);
}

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
  const modelOverrides: Record<string, Partial<typeof stock>> = {};
  for (const { provider, id, contextWindow } of models.getModels()) {
    if (provider === localProviderId) {
      modelOverrides[`${provider}/${id}`] = {
        reserveTokens: Math.min(stock.reserveTokens, Math.floor(contextWindow / 8)),
        keepRecentTokens: Math.min(stock.keepRecentTokens, Math.floor(contextWindow / 4)),
        backgroundTokens: Math.min(stock.backgroundTokens, Math.floor(contextWindow / 4)),
      };
      continue;
    }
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

type Message = View['messages'][number];
type BashCalls = Map<string, NonNullable<Message['bash']>>;
type ChatRow = { entry: EntryRecord; text?: string; tools?: NonNullable<Message['toolGroup']>; message?: Message };

function addCommands(calls: BashCalls, entry: EntryRecord) {
  const message = entry.model?.[0];
  if (message?.role !== 'assistant') return;
  for (const call of message.content) {
    if (call.type !== 'toolCall' || call.name !== 'bash') continue;
    const command = call.arguments.command;
    if (typeof command === 'string') calls.set(call.id, { command, label: bashLabel(command) });
  }
}

function groupable(name: string) {
  return name !== subagentName && name !== 'imagegen' && name !== 'publish_image';
}

function chatRow(entry: EntryRecord): ChatRow | undefined {
  if (ThreadCard.is(entry)) return { entry };
  const message = entry.model?.[0];
  if (message?.role === 'user' && Prompt.is(entry)) return { entry };
  if (message?.role === 'assistant' && message.stopReason !== 'aborted') {
    const text = message.stopReason === 'error'
      ? (isBrokerProvider(message.provider) ? brokerMessage(message.errorMessage) : undefined)
      : runText(contentText(message.content));
    if (text) return { entry, text };
  }
  if (message?.role !== 'toolResult') return;
  const { toolName, isError } = message;
  if (!groupable(toolName) || (isError && brokerMessage(contentText(message.content)))) return { entry };
  return { entry, tools: { count: 1, failed: Number(isError), lastEntry: entry.id } };
}

function mergeTools(first: ChatRow | undefined, last: ChatRow | undefined): ChatRow | undefined {
  if (!first?.tools || !last?.tools) return;
  return { entry: first.entry, tools: { count: first.tools.count + last.tools.count,
    failed: first.tools.failed + last.tools.failed, lastEntry: last.tools.lastEntry } };
}

function rowMessage({ entry, text, tools }: ChatRow, calls: BashCalls): Message {
  const entryId = entry.id;
  const message = entry.model![0];
  if (message.role === 'user' && Prompt.is(entry)) {
    return { id: `user:${entryId}`, entryId, role: 'user', text: attachmentNames(contentText(message.content)), author: entry.data.author, images: entry.data.images };
  }
  if (message.role === 'assistant') return { id: `assistant:${entry.byTaskId}`, entryId, role: 'assistant', text: text! };
  if (message.role !== 'toolResult') throw new Error('Invalid chat row');
  const id = `tool:${message.toolCallId}`;
  if (tools && tools.count > 1) {
    const { count, failed } = tools;
    return { id, entryId, role: 'tool', text: `${count} tool calls${failed ? ` · ${failed} failed` : ''}`, toolGroup: tools };
  }
  let activity = message.toolName === subagentName ? workerActivity(message.details) : undefined;
  if (activity?.status === 'running' && message.isError) {
    activity = { ...activity, status: 'failed', detail: 'Worker stopped before returning a summary' };
  }
  // Durable stamps the result when it settles the call, including errors and aborts.
  if (activity?.startedAt !== undefined) activity = { ...activity, endedAt: message.timestamp };
  const bash = message.toolName === 'bash' ? calls.get(message.toolCallId) : undefined;
  const truncated = ToolResultEntry.is(entry) && entry.data.diagnostics.some(d => d.code === 'truncated');
  const images = message.toolName === 'imagegen' || message.toolName === 'publish_image' || activity
    ? (message.details as { images?: ImageRef[] } | undefined)?.images : undefined;
  return { id, entryId, role: 'tool', text: activity ? 'Subagent' : `${message.toolName}:${message.isError ? ' failed' : ''}\n${contentText(message.content)}`,
    groupable: Boolean(tools), images, bash, truncated: truncated || undefined, ...(activity ? { activity } : {}) };
}

function makeView({ docs }: ConversationView, committed: HistoryPage, calls: BashCalls): View {
  const live = docs[LiveDoc.definition.kind] as LiveState;
  const inbox = docs[InboxDoc.definition.kind] as InboxState;
  const messages = [...committed.messages];
  for (const tool of live.tools ?? []) {
    if (tool.status !== 'done') {
      const activity = tool.name === subagentName ? workerActivity(tool.details) : undefined;
      const text = activity ? 'Subagent' : tool.output ? `${tool.name}: ${tool.status}\n${tool.output}` : `${tool.name}: ${tool.status}`;
      const bash = tool.name === 'bash' ? calls.get(tool.callId) : undefined;
      const truncated = tool.droppedBytes || tool.droppedLines ? true : undefined;
      messages.push({ id: `tool:${tool.callId}`, role: 'tool', groupable: groupable(tool.name), text, bash, truncated, ...(activity ? { activity } : {}) });
    }
  }
  if (live.run && live.generation?.message) {
    const text = runText(contentText(live.generation.message.content));
    if (text) messages.push({ id: `assistant:${live.run.taskId}`, role: 'assistant', text });
  }
  const compactionFailure = live.compactionFailure;
  const compactionError = brokerMessage(compactionFailure?.error.replace(/^Summarization failed: /, ''));
  if (compactionFailure && compactionError) {
    messages.push({ id: `compaction:${compactionFailure.taskId}`, role: 'assistant', text: compactionError });
  }
  const queue = inbox.items.flatMap(item => {
    if (item.mode === 'write' || item.entry?.kind !== Prompt.kind) return [];
    const { author } = item.entry.data as { author: string };
    return [`${author}: ${attachmentNames(contentText(item.content))}`];
  });
  const failure = live.runFailure;
  if (failure?.reason === 'no_model' && failure.detail?.startsWith('Model broker-')) {
    messages.push({ id: `assistant:${failure.taskId}`, role: 'assistant', text: brokerModelUnavailable });
  }
  const stopped = failure?.reason === 'aborted';
  const status = (failure && !stopped) || live.compactionFailure ? 'error'
    : live.run || live.compactions?.length ? 'running'
    : stopped ? 'idle' : messages.length || committed.hasEarlier ? 'finished' : 'idle';
  return { ...committed, status, messages, queue, compacting: Boolean(live.compactions?.length) };
}

export async function openSession(path: string, publish: (view: View, thread?: string) => void, modelConfig: ModelRef | undefined, guest: boolean, initialConfig: RunnerConfig, completionFor: CompletionFor, sendAdmin: AdminSend, sendHandoff?: HandoffSend, threadError?: (thread: string, message: string) => void) {
  const noModel = { provider: '', modelId: '' };
  const model = modelConfig ?? (guest ? noModel : demoModel);
  const real = guest || Boolean(modelConfig);
  const { models: providerModels, local, credentials } = await makeRealModels(guest ? undefined : modelConfig);
  const models = real ? providerModels : makeDemoModels();
  let compaction = real ? realCompactionSettings(models) : { reserveTokens: 512, keepRecentTokens: 256, backgroundTokens: 768 };
  const { catalog, select } = await makeModelSelection(models, model);
  const providerCatalog = real ? catalog : (await makeModelSelection(providerModels, noModel)).catalog;
  providerCatalog.local = local.info;
  let configured = initialConfig;
  const runConfig = makeRunConfig(configured, select);
  const runs = makeRuns(completionFor, runConfig, sendAdmin, sendHandoff);
  function usesBroker() {
    return [runConfig.orchestrator.model, runConfig.worker?.model, runConfig.image, runConfig.classifier,
      configured.orchestrator, configured.worker, configured.image, configured.classifier]
      .some(model => model?.provider && isBrokerProvider(model.provider));
  }
  let repositories: string[] = [];
  let skillCatalog: { turn: string; text: string } | undefined;
  const library = defineExtension({
    name: 'cloud-skills',
    sections: [{ key: 'cloud-skills', tag: false, async render(_input, { abortSignal }) {
      const turn = runs.activeId;
      if (skillCatalog && skillCatalog.turn === turn) return skillCatalog.text;
      const result = await manageSkills({ action: 'list' }, abortSignal);
      if ('error' in result) return result.error;
      const skills = result.skills.filter(skill => !skill.problem);
      const text = skills.length ? 'When a request matches a skill, read its SKILL.md before acting. Resolve relative paths from its folder. Available skills:\n' +
        skills.map(skill => `${skill.name}${skill.id === skill.name ? '' : ` [installed name: ${skill.id}]`}: ${skill.description} (${skill.path})` +
          (skill.type === 'snapshot' ? ` [snapshot source: ${skill.url}]` : ` [${skill.type}]`)).join('\n') : '';
      if (turn) skillCatalog = { turn, text };
      return text;
    } }, {
      key: 'cloud-repositories', tag: false, render: () => repositories.length
        ? 'Additional repositories:\n' + repositories.map(name => '/home/agent/repositories/' + name).join('\n')
        : '',
    }],
  });
  const registry = createRegistry();
  const mcp = guest ? makeMcp(registry) : undefined;
  const workspace = guest ? (await import('./tools.ts')).makeGuestTools() : undefined;
  const installSkill = workspace && makeSkillInstaller(workspace.cwd);
  const sandbox = real ? makeCodemodeSandbox(workspace?.connection) : undefined;
  let harness: Harness | undefined;

  async function closeHarness() {
    try {
      await harness?.close(context);
    } finally {
      await Promise.all([sandbox?.close(), workspace?.connection.close()]);
    }
  }

  try {
    const primary = real ? makeSubagents(() => harness!, () => runConfig.worker) : defineExtension({
      name: 'sample',
      tools: [count],
      hooks: [hook(CompactionTask, {
        beforeCompact: ({ messages }) => ({
          kind: 'summary',
          summary: `Sample counter session. Earlier tool results: ${messages.filter(message => message.role === 'toolResult').length}.`,
        }),
      })],
    });
    const extensions = [runConfig.extension, runs.handoffs.extension, runs.admin.extension, runs.extension, primary,
      ...(mcp ? [mcp.extension] : []),
      ...(sandbox ? [createCodemodeExtension({ sandbox, models: false })] : []),
      ...(workspace ? [workspace.extension] : []),
      ...(workspace ? [library, search, makeImages(models, () => runConfig.image, workspace)] : []),
      ...(installSkill ? [defineExtension({ name: 'cloud-skill-installer', tools: [installSkill] })] : []),
    ];
    for (const extension of extensions) registry.install(extension);
    // Pi's model globals include unrestricted image calls. Expose only the selected classifier as a tool.
    const classifier = sandbox && makeClassifier(() => runConfig.classifier);
    if (classifier) registry.install(classifier);
    await mcp?.load();
    harness = await Harness.open(await openNodeSqliteStorage(path), {
      models,
      registry,
      env: workspace?.env,
      async conversationCreated(tx, conversation) {
        if (conversation.owner || conversation.parent) {
          const { remove } = runs.toolsFor();
          await configure(tx, conversation.id, { tools: { remove: installSkill ? [...remove, installSkill] : remove } });
        }
      },
      settings: () => ({
        extensions: classifier && runConfig.classifier ? [...extensions, classifier] : extensions,
        afterFailedRun: 'continue',
        compaction,
      }),
    }, context);

    const cwd = workspace?.cwd ?? null;
    const root = await harness.root(context, { agent: { model: model.provider ? model : undefined, cwd } });
    await root.configure({ cwd }, context);
    await runs.attach(harness, root, cwd, updateRuns);

    async function* entryPages(conversation: Conversation, query: Parameters<Conversation['entries']>[0]) {
      let cursor: Parameters<Conversation['entries']>[2];
      do {
        const page = await conversation.entries(query, historyPageSize, cursor, context);
        yield page.items;
        cursor = page.next;
      } while (cursor !== undefined);
    }

    async function readRows(conversation: Conversation, maxEntryId: EntryId, minEntryId?: EntryId) {
      const rows: ChatRow[] = [];
      const expanding = minEntryId !== undefined;
      for await (const entries of entryPages(conversation, { maxEntryId, minEntryId, order: expanding ? 'ascending' : 'descending' })) {
        for (const entry of entries) {
          const row = chatRow(entry);
          if (!row) continue;
          if (expanding) {
            if (!row.tools) throw new Error('Invalid tool range');
            if (rows.length === historyPageSize) break;
          } else {
            // Finish the oldest group, then look for one more visible row.
            const merged = mergeTools(row, rows.at(-1));
            if (merged) {
              rows[rows.length - 1] = merged;
              continue;
            }
            if (rows.length === historyPageSize) return { rows: rows.reverse(), hasEarlier: true };
          }
          rows.push(row);
        }
        if (expanding && rows.length === historyPageSize) break;
      }
      return { rows: expanding ? rows : rows.reverse(), hasEarlier: false };
    }

    async function resolveCommands(conversation: Conversation, calls: BashCalls, rows: readonly ChatRow[], live?: LiveState) {
      const missing: { callId: string; taskId: TaskId; entryId?: EntryId }[] = [];
      function add(callId: string, taskId?: TaskId, entryId?: EntryId) {
        if (taskId !== undefined && !calls.has(callId)) missing.push({ callId, taskId, entryId });
      }
      for (const { entry, tools, message } of rows) {
        if (message || (tools && tools.count > 1)) continue;
        const result = entry.model?.[0];
        if (result?.role === 'toolResult' && result.toolName === 'bash') add(result.toolCallId, entry.byTaskId, entry.id);
      }
      for (const tool of live?.tools ?? []) {
        if (tool.name === 'bash' && tool.status !== 'done') add(tool.callId, tool.taskId);
      }
      if (!missing.length) return;
      const unstarted = new Map<TaskId, EntryId>();
      await conversation.commit(async tx => {
        const seen = new Set<EntryId>();
        // The assistant that called bash can be outside this page or invisible.
        for (const { callId, taskId, entryId } of missing) {
          if (calls.has(callId)) continue;
          const task = await tx.task(taskId);
          if (task?.kind === GenerationTask.definition.name && entryId !== undefined) unstarted.set(taskId, entryId);
          if (task?.kind !== ToolTask.definition.name) continue;
          const input = task.input as ToolTaskInput;
          if (!('assistant' in input) || seen.has(input.assistant)) continue;
          seen.add(input.assistant);
          const assistant = await tx.entry(input.assistant);
          if (assistant) addCommands(calls, assistant);
        }
      }, context);
      // An aborted sequential round can have results for calls that had no tool task.
      for (const [taskId, entryId] of unstarted) {
        for await (const entries of entryPages(conversation, { maxEntryId: (entryId - 1) as EntryId })) {
          const assistant = entries.find(entry => entry.byTaskId === taskId && entry.model?.[0]?.role === 'assistant');
          if (!assistant) continue;
          addCommands(calls, assistant);
          break;
        }
      }
    }

    function cardMessage(entryId: EntryId, record: ThreadRecord): Message {
      const thread = runs.threadStatus(record);
      return { id: `thread:${thread.id}`, entryId, role: 'tool', text: thread.name, thread, run: record.receipt };
    }

    function chatPage(rows: readonly ChatRow[], hasEarlier: boolean, calls: BashCalls, cards: ReadonlyMap<string, ThreadRecord>): HistoryPage {
      return { messages: rows.map(row => ThreadCard.is(row.entry)
        ? cardMessage(row.entry.id, cards.get(row.entry.data.id)!) : (row.message ??= rowMessage(row, calls))),
      firstEntry: rows[0]?.entry.id, hasEarlier };
    }

    async function loadCards(rows: readonly ChatRow[], cards: Map<string, ThreadRecord>) {
      const ids = new Set(rows.flatMap(({ entry }) => ThreadCard.is(entry) ? [entry.data.id] : []));
      await Promise.all([...ids].map(async id => {
        if (!cards.has(id)) cards.set(id, (await runs.thread(id))!);
      }));
      return ids;
    }

    let gitStatus: View['gitStatus'];
    let gitCheck = 0;
    let closing = false;
    let wanted = new Set<string>();
    let watchUpdate = Promise.resolve();
    const watched = new Map<string, Awaited<ReturnType<typeof track>>>();

    function publishView(current: View, usedTokens: number, thread?: string) {
      if (closing || (thread !== undefined && !wanted.has(thread))) return;
      const { model, thinkingLevel } = runConfig.orchestrator;
      const { provider, modelId } = model!;
      const contextWindow = catalog.models.find(item => item.provider === provider && item.id === modelId)?.contextWindow;
      const worker = runConfig.worker?.model;
      const workerMissing = worker && !catalog.models.some(item => item.provider === worker.provider && item.id === worker.modelId);
      const view: View = {
        ...current,
        queue: [...current.queue, ...runs.queue.map(({ text, target }) =>
          target?.thread === thread ? attachmentNames(text) : target?.name ?? 'Main chat')],
        queueIds: [...current.queue.map(() => null), ...runs.queue.map(({ id }) => id)],
        run: runs.currentFor(thread),
        finishedRunId: runs.finishedRunId,
        status: runs.failed ? 'error' : runs.busy ? 'running' : current.status,
        compacting: current.compacting || runs.compacting,
        gitStatus,
        ...(!contextWindow || workerMissing ? { modelRequired: true } : {
          context: { usedTokens, contextWindow, provider, modelId, thinking: thinkingLevel ?? 'Provider default' },
        }),
      };
      if (thread === undefined) publish(view);
      else publish(view, thread);
    }

    async function track(conversation: Conversation, record?: ThreadRecord) {
      const watch = await conversation.watch(context, { min: historyPageSize });
      try {
        const initial = watch.value;
        let tail = initial.entries.at(-1)?.id;
        const { rows, hasEarlier: earlier } = tail === undefined
          ? { rows: [], hasEarlier: false } : await readRows(conversation, tail);
        let hasEarlier = earlier;
        const receipts = await runs.receipts(rows.map(row => row.entry));
        const cards = new Map<string, ThreadRecord>();
        await loadCards(rows, cards);
        const calls: BashCalls = new Map();
        for (const entry of initial.entries) addCommands(calls, entry);
        await resolveCommands(conversation, calls, rows, initial.docs[LiveDoc.definition.kind] as LiveState);
        let committed = chatPage(rows, hasEarlier, calls, cards);
        let current = makeView(initial, committed, calls);
        let usedTokens = contextTokens(await conversation.context(context, { at: tail }));
        if (record) {
          record = (await runs.thread(record.thread.id))!;
          // A turn can settle while the initial watch loads.
          for (const [id, receipt] of await runs.receipts(rows.map(row => row.entry))) receipts.set(id, receipt);
        }

        function emit(updates?: ReadonlyMap<string, ThreadRecord>) {
          const thread = record && runs.threadStatus(record);
          const threadUpdates = !thread && updates?.size ? [...updates.values()].map(item => ({
            thread: runs.threadStatus(item), run: item.receipt,
          })) : undefined;
          publishView({ ...current, threadUpdates, ...(thread ? { thread } : {}), messages: current.messages.map(message => {
            if (message.thread) return cardMessage(message.entryId as EntryId, cards.get(message.thread.id)!);
            const run = message.entryId === undefined ? undefined : receipts.get(message.entryId);
            return run ? { ...message, run } : message;
          }) }, usedTokens, thread?.id);
        }
        function append(entries: readonly EntryRecord[]) {
          for (const entry of entries) {
            addCommands(calls, entry);
            const row = chatRow(entry);
            if (!row) continue;
            const merged = mergeTools(rows.at(-1), row);
            if (merged) rows[rows.length - 1] = merged;
            else rows.push(row);
          }
        }
        watch.start(async call => {
          if (call.kind !== 'value') return;
          const live = call.value.docs[LiveDoc.definition.kind] as LiveState;
          const { entries, before } = call.value;
          const last = entries.at(-1)?.id;
          const previous = tail;
          if (previous !== last) {
            // A folded watch update can trim appends before this listener sees them.
            if (before !== undefined && (previous === undefined || before > previous)) {
              for await (const missed of entryPages(conversation, { minEntryId: previous === undefined ? undefined : (previous + 1) as EntryId,
                maxEntryId: before, order: 'ascending' })) append(missed);
            }
            append(previous === undefined ? entries : entries.filter(entry => entry.id > previous));
            if (rows.length > historyPageSize) {
              rows.splice(0, rows.length - historyPageSize);
              hasEarlier = true;
            }
            await resolveCommands(conversation, calls, rows, live);
            usedTokens = contextTokens(await conversation.context(context, { at: last }));
            // Keep records for the old page until the new page can be published.
            const ids = await loadCards(rows, cards);
            const added = rows.filter(row => previous === undefined || row.entry.id > previous);
            for (const [id, receipt] of await runs.receipts(added.map(row => row.entry))) receipts.set(id, receipt);
            for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id);
            committed = chatPage(rows, hasEarlier, calls, cards);
            const liveIds = new Set(live.tools?.map(tool => tool.callId));
            for (const id of calls.keys()) if (!liveIds.has(id)) calls.delete(id);
            for (const id of receipts.keys()) if (id < committed.firstEntry!) receipts.delete(id);
            tail = last;
          }
          current = makeView(call.value, committed, calls);
          emit();
        });
        void watch.closed.then(end => {
          if (end.kind !== 'failed') return;
          current = { ...current, status: 'error' };
          emit();
        });
        return {
          emit,
          stop: () => watch.stop(),
          update(threads: ReadonlyMap<string, ThreadRecord>, finished?: FinishedRun) {
            if (record) record = threads.get(record.thread.id) ?? record;
            for (const [id, card] of threads) if (cards.has(id)) cards.set(id, card);
            if (finished?.conversation === conversation.id && finished.entry !== undefined && finished.entry >= (current.firstEntry ?? 0)) {
              receipts.set(finished.entry, finished.receipt);
            }
            emit(threads);
          },
        };
      } catch (error) {
        await watch.stop();
        throw error;
      }
    }

    const main = await track(root);
    function emitViews() {
      main.emit();
      for (const watcher of watched.values()) watcher.emit();
    }
    function updateRuns(threads: ReadonlyMap<string, ThreadRecord>, finished?: FinishedRun) {
      main.update(threads, finished);
      for (const watcher of watched.values()) watcher.update(threads, finished);
      if (finished && workspace) void refreshGit().catch(() => console.error('Could not refresh Git status'));
    }
    async function refreshGit(names?: string[], publishUnchanged = false) {
      if (names) repositories = names;
      const check = ++gitCheck;
      const next = await workspace?.gitStatus();
      if (check !== gitCheck) return;
      const changed = next !== gitStatus;
      gitStatus = next;
      if (changed || publishUnchanged) emitViews();
    }
    await refreshGit(await workspace?.repositoryNames(), true);
    if (guest) {
      // Resuming without the provider can permanently settle accepted work as no_model.
      if (usesBroker() && (runs.busy || runs.queue.length)) await brokerCatalogReady;
      syncBroker();
    }
    await runs.resume();
    harness.resume();

    function syncBroker() {
      if (closing) return;
      updateBrokerCatalog(providerModels, providerCatalog);
      runConfig.configure(configured);
      if (real) compaction = realCompactionSettings(models);
      emitViews();
    }

    async function lookupThread(id: string) {
      if (typeof id === 'string' && threadIdPattern.test(id)) return runs.thread(id);
    }

    return {
      catalog: providerCatalog, mcp, syncBroker,
      watchThreads(ids: string[]) {
        const requested = wanted = new Set(ids);
        const updated = watchUpdate.then(async () => {
          if (closing || requested !== wanted) return;
          for (const [id, watcher] of watched) {
            if (requested.has(id)) continue;
            watched.delete(id);
            await watcher.stop();
          }
          await Promise.all([...requested].map(async id => {
            if (wanted !== requested || closing) return;
            const existing = watched.get(id);
            if (existing) return existing.emit();
            try {
              const record = await lookupThread(id);
              if (wanted !== requested || closing) return;
              if (!record) return threadError?.(id, 'Unknown automation thread');
              const watcher = await track(await runs.conversation(record.conversation), record);
              if (wanted !== requested || closing) return await watcher.stop();
              watched.set(id, watcher);
              watcher.emit();
            } catch {
              if (wanted === requested && !closing) threadError?.(id, 'Could not load automation thread');
            }
          }));
        });
        watchUpdate = updated.catch(() => {});
        return updated;
      },
      threads: (automation: string) => runs.threads(automation),
      async history(before: number, tools?: number, thread?: string): Promise<HistoryPage> {
        const record = thread === undefined ? undefined : await lookupThread(thread);
        if (thread !== undefined && !record) throw new Error('Unknown automation thread');
        const conversation = record ? await runs.conversation(record.conversation) : root;
        const { rows, hasEarlier } = await readRows(conversation, (before - 1) as EntryId, tools as EntryId | undefined);
        const calls: BashCalls = new Map();
        await resolveCommands(conversation, calls, rows);
        const cards = new Map<string, ThreadRecord>();
        await loadCards(rows, cards);
        const page = chatPage(rows, hasEarlier, calls, cards);
        if (tools !== undefined) return page;
        const receipts = await runs.receipts(rows.map(row => row.entry));
        return { ...page, messages: page.messages.map(message => {
          const run = receipts.get(message.entryId!);
          return run ? { ...message, run } : message;
        }) };
      },
      feedback(request: FeedbackRequest, signal: AbortSignal, messages: View['messages'], progress: (stage: string) => void) {
        const { provider, modelId } = runConfig.orchestrator.model!;
        return guideFeedback(models, { orchestrator: { provider, modelId, thinking: '' }, classifier: runConfig.classifier },
          request, signal, feedbackContext(messages, runConfig.instructions), progress);
      },
      async authorize(request: AuthorizationRequest, interaction: ProviderInteraction) {
        if (request.method === 'local-save' || request.method === 'local-remove') {
          if (runs.busy || runs.queue.length) throw new LocalModelsError('Wait for the agent to be idle before changing the local endpoint');
          const detail = await local.manage(request, interaction.signal);
          await updateLocalCatalog(providerModels, providerCatalog, local.info);
          runConfig.configure(configured);
          if (real) compaction = realCompactionSettings(models);
          emitViews();
          return detail;
        }
        if (request.method === 'disconnect') {
          const detail = await disconnectCredential(providerModels, credentials, providerCatalog, request, interaction.signal, () => {
            if (!guest || runs.busy || runs.queue.length) throw new CredentialDisconnectError('Wait for the VM to be idle before disconnecting');
            const orchestrator = runConfig.orchestrator.model!;
            if ([orchestrator, runConfig.worker?.model, runConfig.image, runConfig.classifier].some(model => model?.provider === request.provider)) {
              throw new CredentialDisconnectError('Change and save every model that uses this provider before disconnecting');
            }
            if (!isBrokerProvider(orchestrator.provider) || !catalog.models.some(model => model.provider === orchestrator.provider && model.id === orchestrator.modelId)) {
              throw new CredentialDisconnectError('Select and save an available shared orchestrator model before disconnecting');
            }
          });
          if (real) compaction = realCompactionSettings(models);
          emitViews();
          return detail;
        }
        const broker = guest && request.method === 'refresh' ? refreshBrokerCatalog(AbortSignal.any([
          interaction.signal, AbortSignal.timeout(15_000),
        ])).then(() => { syncBroker(); return undefined; }, error => {
          if (usesBroker() || brokerExa() || providerCatalog.providers.some(item => isBrokerProvider(item.id))) {
            return (error instanceof Error && brokerMessage(error.message)) || 'Could not refresh shared models';
          }
        }) : undefined;
        const [detail, brokerDetail] = await Promise.all([authorize(providerModels, providerCatalog, request, interaction), broker]);
        runConfig.configure(configured);
        if (real) compaction = realCompactionSettings(models);
        emitViews();
        return detail && brokerDetail ? `${detail}\n${brokerDetail}` : detail ?? brokerDetail;
      },
      async skills(request: SkillRequest): Promise<SkillResult> {
        if (!guest) return { error: 'Skills require an agent VM' };
        return manageSkills(request);
      },
      async submit(id: string, author: string, text: string, pictures: Picture[] = [], options?: RunOptions, handoff?: Handoff, thread?: string, fresh?: ThreadSpec, adminGrant?: string, notification?: AutomationNotification) {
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
          const input = guest && pictures.length ? [text, await saveAttachments(id, pictures)].filter(Boolean).join('\n\n') : text;
          const content = visual.length ? [
            ...(input ? [{ type: 'text' as const, text: input }] : []),
            ...visual.map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType })),
          ] : input;
          return { content, images };
        }, options, handoff, thread, fresh, adminGrant, notification);
      },
      control: runs.control,
      configure(config: RunnerConfig) {
        runConfig.configure(config);
        configured = config;
        if (!runs.busy) emitViews();
      },
      refreshGit,
      async close() {
        closing = true;
        gitCheck++;
        runs.close();
        try {
          await watchUpdate;
          await Promise.all([main.stop(), ...[...watched.values()].map(watcher => watcher.stop())]);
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
