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
import type { Handoff, HistoryPage, ProviderRequest, RunnerConfig, View } from '../../packages/protocol/index.ts';
import type { ImageRef, Picture } from '../../packages/protocol/media.ts';
import type { RunOptions } from '../../packages/protocol/runs.ts';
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
import { budgetPrefix, earlyEnd, finishPrefix, makeRuns, Prompt, runText, type CompletionFor } from './runs.ts';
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
  const message = entry.model?.[0];
  if (message?.role === 'user' && Prompt.is(entry)) return { entry };
  if (message?.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error') {
    const text = runText(contentText(message.content));
    if (text) return { entry, text };
  }
  if (message?.role !== 'toolResult') return;
  const { toolName, isError } = message;
  if (!groupable(toolName)) return { entry };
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
    return { id: `user:${entryId}`, entryId, role: 'user', text: contentText(message.content), author: entry.data.author, images: entry.data.images };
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
  const queue = inbox.items.flatMap(item => {
    if (item.mode === 'write' || item.entry?.kind !== Prompt.kind) return [];
    const { author } = item.entry.data as { author: string };
    return [`${author}: ${contentText(item.content)}`];
  });
  const status = live.runFailure || live.compactionFailure ? 'error'
    : live.run || live.compactions?.length ? 'running'
    : messages.length || committed.hasEarlier ? 'finished' : 'idle';
  return { ...committed, status, messages, queue, compacting: Boolean(live.compactions?.length) };
}

export async function openSession(path: string, publish: (view: View) => void, modelConfig: ModelRef | undefined, guest: boolean, initialConfig: RunnerConfig, completionFor: CompletionFor, sendHandoff?: HandoffSend) {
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
  const runs = makeRuns(completionFor, sendHandoff);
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
    const watch = await root.watch(context, { min: historyPageSize });
    await runs.attach(harness, root, publishView);

    async function* entryPages(query: Parameters<typeof root.entries>[0]) {
      let cursor: Parameters<typeof root.entries>[2];
      do {
        const page = await root.entries(query, historyPageSize, cursor, context);
        yield page.items;
        cursor = page.next;
      } while (cursor !== undefined);
    }

    async function readRows(maxEntryId: EntryId, minEntryId?: EntryId) {
      const rows: ChatRow[] = [];
      const expanding = minEntryId !== undefined;
      for await (const entries of entryPages({ maxEntryId, minEntryId, order: expanding ? 'ascending' : 'descending' })) {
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

    async function resolveCommands(calls: BashCalls, rows: readonly ChatRow[], live?: LiveState) {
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
      await root.commit(async tx => {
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
        for await (const entries of entryPages({ maxEntryId: (entryId - 1) as EntryId })) {
          const assistant = entries.find(entry => entry.byTaskId === taskId && entry.model?.[0]?.role === 'assistant');
          if (!assistant) continue;
          addCommands(calls, assistant);
          break;
        }
      }
    }

    function chatPage(rows: readonly ChatRow[], hasEarlier: boolean, calls: BashCalls): HistoryPage {
      return { messages: rows.map(row => row.message ??= rowMessage(row, calls)), firstEntry: rows[0]?.entry.id, hasEarlier };
    }

    let tail = watch.value.entries.at(-1)?.id;
    let hasEarlier = false;
    const rows: ChatRow[] = [];
    if (tail !== undefined) {
      const initial = await readRows(tail);
      rows.push(...initial.rows);
      hasEarlier = initial.hasEarlier;
    }
    await runs.preload(rows.map(row => row.entry));
    const live = watch.value.docs[LiveDoc.definition.kind] as LiveState;
    const calls: BashCalls = new Map();
    for (const entry of watch.value.entries) addCommands(calls, entry);
    await resolveCommands(calls, rows, live);
    let committed = chatPage(rows, hasEarlier, calls);
    let current = makeView(watch.value, committed, calls);
    let usedTokens = contextTokens(await root.context(context, { at: tail }));
    let run = live.run;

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
      const live = call.value.docs[LiveDoc.definition.kind] as LiveState;
      const finishedTurn = run && (!live.run || run.first !== live.run.first);
      run = live.run;
      const { entries, before } = call.value;
      const last = entries.at(-1)?.id;
      const previous = tail;
      if (previous !== last) {
        // A folded watch update can trim appends before this listener sees them.
        if (before !== undefined && (previous === undefined || before > previous)) {
          for await (const missed of entryPages({ minEntryId: previous === undefined ? undefined : (previous + 1) as EntryId,
            maxEntryId: before, order: 'ascending' })) append(missed);
        }
        append(previous === undefined ? entries : entries.filter(entry => entry.id > previous));
        if (rows.length > historyPageSize) {
          rows.splice(0, rows.length - historyPageSize);
          hasEarlier = true;
        }
        await resolveCommands(calls, rows, live);
        committed = chatPage(rows, hasEarlier, calls);
        const liveIds = new Set(live.tools?.map(tool => tool.callId));
        for (const id of calls.keys()) if (!liveIds.has(id)) calls.delete(id);
        usedTokens = contextTokens(await root.context(context, { at: last }));
        tail = last;
      }
      current = makeView(call.value, committed, calls);
      runs.prune(current.firstEntry);
      if (finishedTurn) await refreshGit(undefined, true);
      else publishView();
    });
    void watch.closed.then(end => {
      if (end.kind !== 'failed') return;
      current = { ...makeView(watch.value, committed, calls), status: 'error' };
      publishView();
    });
    await runs.resume();
    harness.resume();

    return {
      catalog: providerCatalog,
      async history(before: number, tools?: number): Promise<HistoryPage> {
        const { rows, hasEarlier } = await readRows((before - 1) as EntryId, tools as EntryId | undefined);
        const calls: BashCalls = new Map();
        await resolveCommands(calls, rows);
        const page = chatPage(rows, hasEarlier, calls);
        if (tools !== undefined) return page;
        const receipts = await runs.receipts(rows.map(row => row.entry));
        return { ...page, messages: page.messages.map(message => {
          const run = receipts.get(message.entryId!);
          return run ? { ...message, run } : message;
        }) };
      },
      async authorize(request: ProviderRequest | { method: 'refresh' }, interaction: ProviderInteraction) {
        const detail = await authorize(providerModels, providerCatalog, request, interaction);
        if (modelConfig) compaction = realCompactionSettings(models);
        return detail;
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
