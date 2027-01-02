import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import type { JsonRepresentation } from '@earendil-works/chord/json';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  CompactionTask, configure, defineDoc, defineDocFamily, defineEntry, defineExtension, GenerationTask, hook, InboxDoc, LiveDoc, UsageDoc,
  type Conversation, type ConversationId, type Cursor, type EntryId, type EntryRecord, type Harness, type SubmissionId, type TaskId, type UserInput, type UsageState,
} from '@earendil-works/pi-durable';
import { manualThreadSource, type Handoff, type RunAction, type ThreadSpec } from '../../packages/protocol/index.ts';
import type { ImageRef } from '../../packages/protocol/media.ts';
import { validateOptions, type AutomationNotification, type RunOptions, type RunStats } from '../../packages/protocol/runs.ts';
import { canSendHandoff, makeHandoffs, type HandoffSend } from './handoffs.ts';
import { makeAdminTools, type AdminSend } from './admin-tools.ts';
import { makeNotifyUser } from './notify-user.ts';
import type { makeRunConfig } from './run-config.ts';
import { Thread, ThreadCard, ThreadIds, ThreadRequest, threadIdPattern, type ThreadRecord } from './threads.ts';

export const Prompt = defineEntry<{ id?: string; author: string; images?: ImageRef[] }>('cloud.prompt');
export const earlyEnd = '[[cloud-run:done]]';
export const budgetPrefix = 'Cloud Agents run target: ';
export const finishPrefix = 'Cloud Agents final response: ';
const marker = /\s*\[\[cloud-run:done\]\]\s*$/;
export function runText(text: string) { return text.replace(marker, ''); }

type Counters = Pick<RunStats, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;
type Target = { thread: string; name: string; conversation: ConversationId };
type Pending = { id: string; author: string; content: JsonRepresentation<UserInput>; images?: ImageRef[]; options: RunOptions; handoff?: Handoff; target?: Target; notification?: AutomationNotification };
type Active = {
  id: string;
  options: RunOptions;
  handoff?: Handoff;
  target?: Target;
  notification?: AutomationNotification;
  notice?: { task: TaskId; message: string };
  submission: SubmissionId;
  firstTask: TaskId;
  placed: number;
  baseline: Counters;
  usageScope?: ConversationId;
  finish?: true;
  stop?: true;
  final?: { afterYield?: TaskId };
};
type RunState = { queue: Pending[]; active?: Active; finishedRunId?: string | null };
const RunQueue = defineDoc<RunState>({
  kind: 'cloud.run-queue', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ queue: [] }), checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 16,
});
const RunReceipt = defineDocFamily<RunStats, RunStats>({
  kind: 'cloud.run-receipt', version: 1, scope: 'conversation', history: 'latest', fork: 'initial', family: true,
  initial: stats => stats, checkpointWhen: () => true,
});

function sum(usage: UsageState): Counters {
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const bucket of [usage.models, usage.tools]) {
    for (const value of Object.values(bucket)) {
      total.input += value.input;
      total.output += value.output;
      total.cacheRead += value.cacheRead;
      total.cacheWrite += value.cacheWrite;
    }
  }
  return total;
}

function delta(total: Counters, baseline: Counters): Counters {
  return {
    input: total.input - baseline.input, output: total.output - baseline.output,
    cacheRead: total.cacheRead - baseline.cacheRead, cacheWrite: total.cacheWrite - baseline.cacheWrite,
  };
}

function canNotify(mode?: AutomationNotification) { return mode === 'agent' || mode === 'always'; }
function target({ minutes, tokens }: RunOptions) { return minutes !== undefined || tokens !== undefined; }
function budget({ options, started, input, output, cacheWrite }: RunStats, now: number, answer?: Counters) {
  if (options.minutes !== undefined) {
    return { used: Math.floor((now - started) / 1000), limit: options.minutes * 60, unit: 'seconds' };
  }
  if (options.tokens !== undefined) {
    return { used: input + output + cacheWrite + (answer ? answer.input + answer.output + answer.cacheWrite : 0), limit: options.tokens, unit: 'tokens' };
  }
}

function finishInstruction({ finalPrompt }: RunOptions) {
  return `${finishPrefix}Stop optional work and give the user a final answer now. Report any incomplete work or blockers. No padding.${finalPrompt ? ` Follow the user's final instructions:\n${finalPrompt}` : ''}`;
}

type Completion = (message?: string, thread?: string) => void;
export type CompletionFor = (id: string) => Completion | undefined;
export type FinishedRun = { conversation: ConversationId; entry?: EntryId; receipt: RunStats };

export function makeRuns(completionFor: CompletionFor, runConfig: ReturnType<typeof makeRunConfig>, sendAdmin: AdminSend, sendHandoff?: HandoffSend, checkAndroid?: (ctx: Context) => Promise<boolean | undefined>) {
  let harness: Harness;
  let root: Conversation;
  let cwd: string | null;
  let notify: (threads: ReadonlyMap<string, ThreadRecord>, finished?: FinishedRun) => void;
  let detach: (() => void) | undefined;
  let closed = false;
  let scheduled = false;
  let sequence = Promise.resolve();
  let current: RunStats | undefined;
  let settled: { id: SubmissionId; answered: boolean; alert?: Completion } | undefined;
  let failed = false;
  let compacting = false;
  let legacyRunning = false;
  let activeRun: Active | undefined;
  let finishedRunId: RunState['finishedRunId'];
  let queued: { id: string; text: string; target?: Target }[] = [];
  const changedThreads = new Map<string, ThreadRecord>();
  // Grants are connection-bound and must not survive in the Durable queue or transcript.
  const adminGrants = new Map<string, string>();

  function serialize<T>(work: () => Promise<T>) {
    const result = sequence.then(work);
    sequence = result.then(() => {}, () => {});
    return result;
  }

  function read(ctx: Context = context) { return harness.snapshot(RunQueue, root.id, ctx); }
  function adopt(state: RunState | undefined) {
    activeRun = state?.active;
    finishedRunId = state?.finishedRunId;
    queued = (state?.queue ?? []).map(({ id, author, content, target }) => ({ id, text: `${author}: ${contentText(content)}`, target }));
  }
  function thread(id: string) { return harness.snapshot(Thread, root.id, id, context); }
  function conversationId(active?: Active) { return active?.target?.conversation ?? root.id; }
  async function conversation(id: ConversationId) { return id === root.id ? root : (await harness.conversation(id, context))!; }
  function publish(finished?: FinishedRun) {
    notify(changedThreads, finished);
    changedThreads.clear();
  }
  const handoffs = makeHandoffs(async ({ conversationId, taskId }, ctx) => {
    if (conversationId !== root?.id) return;
    const active = (await read(ctx))?.active;
    if (!active?.handoff || active.stop) return;
    const live = await harness.snapshot(LiveDoc, root.id, ctx);
    if (!live?.run?.inputs.includes(active.submission)) return;
    if (live.run.taskId !== taskId && !live.tools?.some(tool => tool.taskId === taskId)) return;
    return { id: active.id, handoff: active.handoff };
  }, sendHandoff);
  const admin = makeAdminTools(async ({ conversationId, taskId }, ctx) => {
    if (conversationId !== root?.id) return;
    // Wait for admission to publish the active run on the socket before requesting a mutation.
    await sequence;
    const active = (await read(ctx))?.active;
    if (!active || active.stop || active.handoff || active.target) return;
    const grant = adminGrants.get(active.id);
    if (!grant) return;
    const live = await harness.snapshot(LiveDoc, root.id, ctx);
    if (!live?.run?.inputs.includes(active.submission) || !live.tools?.some(tool => tool.taskId === taskId)) return;
    return { id: active.id, grant };
  }, sendAdmin);
  const notifyUser = makeNotifyUser(({ conversationId: id, taskId, commit }, ctx, message) => commit(async tx => {
    const active = (await tx.doc(RunQueue, root.id)).active;
    if (!active || active.handoff || active.stop || !canNotify(active.notification) || id !== conversationId(active)) {
      throw new Error('Only the active automation can set a notification');
    }
    const live = await tx.doc(LiveDoc, id);
    if (!live.run?.inputs.includes(active.submission) || !live.tools?.some(tool => tool.taskId === taskId)) {
      throw new Error('Only the active automation can set a notification');
    }
    if (active.notice) {
      // Recovery can replay the tool after its decision was stored but before its result was committed.
      if (active.notice.task === taskId) return;
      throw new Error('This run already has a notification');
    }
    active.notice = { task: taskId, message };
  }, ctx));
  function toolsFor(handoff?: Handoff, allowAdmin = false, allowNotify = false) {
    return { remove: [...(canSendHandoff(handoff) ? [] : handoffs.tools.remove), ...(allowAdmin ? [] : admin.tools), ...(allowNotify ? [] : [notifyUser])] };
  }
  async function used(scope: ConversationId | undefined, ctx: Context = context) {
    // Runs admitted by older runners have a store-wide baseline.
    if (scope === undefined) return sum(await harness.usage(ctx));
    return harness.commit(async tx => {
      const conversations = [scope];
      const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      for (const id of conversations) {
        const usage = sum(await tx.doc(UsageDoc, id));
        for (const key of Object.keys(total) as (keyof Counters)[]) total[key] += usage[key];
        let cursor: Cursor | undefined;
        do {
          const page = await tx.scanConversations({ ownerConversationId: id }, 128, cursor);
          for (const child of page.items) conversations.push(child.id);
          cursor = page.next;
        } while (cursor !== undefined);
      }
      return total;
    }, ctx);
  }
  async function stats(active: Active, total: Counters, ctx: Context = context): Promise<RunStats> {
    const first = await harness.getTask(active.firstTask, ctx);
    return {
      id: active.id, options: active.options, started: first?.startedAt ?? active.placed,
      ...delta(total, active.baseline), status: active.finish || active.final || active.stop ? 'finishing' : 'running',
    };
  }

  async function beginFinal(active: Active, final: NonNullable<Active['final']>, ctx: Context) {
    return root.commit(async tx => {
      const current = (await tx.doc(RunQueue, root.id)).active;
      if (current?.id !== active.id || current.stop) return false;
      current.final = final;
      if (current.target) (await tx.doc(Thread, root.id, current.target.thread, null)).thread.status = 'finishing';
      return true;
    }, ctx);
  }

  let runtime: { turn: string; conversation: ConversationId; mode: string; vm: string } | undefined;
  const extension = defineExtension({
    name: 'cloud-runs',
    tools: [notifyUser],
    sections: checkAndroid ? [{
      key: 'cloud-runtime',
      async render({ conversationId: id }, ctx) {
        // The orchestrator and its subagents share the same VM for the whole turn.
        if (!runtime || runtime.turn !== activeRun?.id) {
          const active = (await read(ctx))?.active;
          if (!active) return;
          const android = await checkAndroid(ctx);
          let mode = 'Main chat';
          if (active.handoff) mode = 'Main chat with handoff';
          else if (active.notification !== undefined) mode = active.target ? 'Automation in a fresh thread' : 'Automation in main chat';
          else if (active.target) {
            const record = await thread(active.target.thread);
            mode = record?.thread.automation === manualThreadSource ? 'Manual thread' : 'Automation thread follow-up';
          }
          const vm = `VM: ${process.platform}/${process.arch}` + (android === undefined ? '' : `. Android attached: ${android}`);
          runtime = { turn: active.id, conversation: conversationId(active), mode, vm };
        }
        return `Turn: ${id === runtime.conversation ? runtime.mode : 'Subagent'}. ${runtime.vm}`;
      },
    }] : [],
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        if (!activeRun || api.conversationId !== conversationId(activeRun)) return;
        const active = (await read(ctx))?.active;
        if (!active || active.stop || api.conversationId !== conversationId(active)) return;
        const { options, final } = active;
        let finishing = false;
        if (final && final.afterYield !== api.taskId) {
          finishing = !messages.some(message => message.role === 'user' && message.content === finishInstruction(options));
        } else if (!final && active.finish) finishing = await beginFinal(active, {}, ctx);
        else if (target(options)) {
          const progress = budget(await stats(active, await used(active.usageScope, ctx), ctx), api.now())!;
          if (!final && progress.used >= progress.limit) finishing = await beginFinal(active, {}, ctx);
          else {
            const content = `${budgetPrefix}${progress.used} of ${progress.limit} ${progress.unit} used. Use the remaining budget only for meaningful work on the user's task. Do not wait or pad the run. If the work is complete with no worthwhile next step, or you are blocked and cannot proceed safely, explain why and end your answer with ${earlyEnd}.`;
            return { messages: [...messages, { role: 'system', content, timestamp: api.now() }] };
          }
        }
        // Final instructions come from the user, not the system prompt.
        if (finishing) return { messages: [...messages, { role: 'user', content: finishInstruction(options), timestamp: api.now() }] };
      },
      async onYield(answer, api, ctx) {
        if (!activeRun || api.conversationId !== conversationId(activeRun)) return;
        const active = (await read(ctx))?.active;
        if (!active || active.stop || api.conversationId !== conversationId(active)) return;
        const { options, final } = active;
        if (final) {
          // Recovery can retry the yielding generation before it commits the continuation.
          if (final.afterYield === api.taskId) return { kind: 'continue', continue: finishInstruction(options) };
          return;
        }
        if (target(options) && !active.finish) {
          // onYield runs before Durable adds this answer to the usage ledger.
          const progress = budget(await stats(active, await used(active.usageScope, ctx), ctx), api.now(), answer.usage)!;
          const text = contentText(answer.content);
          const explained = marker.test(text) && runText(text).trim();
          if (progress.used < progress.limit && !explained) {
            return { kind: 'continue', continue: `${budgetPrefix}${progress.used} of ${progress.limit} ${progress.unit} used. Continue with the next useful step on the user's task. Do not repeat completed work, wait, or pad the run. If no worthwhile step remains or you cannot proceed safely, explain why and end your answer with ${earlyEnd}.` };
          }
        }
        if (options.finalPrompt && await beginFinal(active, { afterYield: api.taskId }, ctx)) {
          return { kind: 'continue', continue: finishInstruction(options) };
        }
      },
    })],
  });

  function takeAlert(active: Active) {
    if (settled?.id !== active.submission) return;
    const { alert } = settled;
    settled = undefined;
    if (!alert || active.notification === 'off' || (active.notification === 'agent' && !active.notice)) return;
    if (active.notification === undefined) return () => alert(undefined, active.target?.thread);
    return () => alert(active.notice?.message, active.target?.thread);
  }

  async function advance() {
    if (closed) return;
    const { queue, active } = await read() ?? { queue: [] };
    const owner = await conversation(conversationId(active));
    let live = (await harness.snapshot(LiveDoc, owner.id, context))!;
    if (active?.stop) {
      if (current?.id === active.id) {
        current = { ...current, status: 'finishing' };
        publish();
      }
      // App follow-ups are not in Durable's inbox, which Conversation.abort withdraws.
      await owner.abort(context, { background: true });
      live = (await harness.snapshot(LiveDoc, owner.id, context))!;
    }
    // Finish accounting for background compactions, including those in subagents, before the next baseline.
    compacting = Boolean(live.compactions?.length) || (!live.run && (active !== undefined || queue.length > 0)
      && (await harness.inspect(context)).tasks.some(({ record }) => record.kind === CompactionTask.definition.name));
    legacyRunning = !active && Boolean(live.run);
    const busy = live.run || compacting;
    let alert = !live.run && compacting && active && !active.stop && settled?.answered ? takeAlert(active) : undefined;
    let finishedRun: FinishedRun | undefined;
    if (active || (!busy && queue.length)) {
      current = active && await stats(active, await used(active.usageScope));
      if (!busy) {
        if (active) {
          const finished = active;
          const run = current!;
          const { entry, receipt } = await root.commit(async tx => {
            const outcome = (await tx.submission(finished.submission))!;
            const answer = outcome.answer === undefined ? undefined : await tx.entry(outcome.answer);
            const taskId = answer?.byTaskId ?? live.runFailure?.taskId;
            const task = taskId === undefined ? undefined : await tx.task(taskId);
            const receipt: RunStats = {
              ...run, ended: task?.endedAt ?? Date.now(),
              status: finished.stop || outcome.reason === 'aborted' ? 'stopped' : outcome.status === 'done' ? 'finished' : 'failed',
            };
            const entry = outcome.answer ?? outcome.entry;
            if (entry !== undefined) await tx.doc(RunReceipt, owner.id, String(entry), receipt);
            if (finished.handoff || finished.stop || canNotify(finished.notification) || adminGrants.has(finished.id)) {
              await configure(tx, owner.id, { tools: toolsFor() });
            }
            if (finished.target) {
              const saved = await tx.doc(Thread, root.id, finished.target.thread, null);
              saved.thread.status = receipt.status;
              saved.receipt = receipt;
            }
            const state = await tx.doc(RunQueue, root.id);
            state.finishedRunId = receipt.status === 'finished' ? receipt.id : null;
            delete state.active;
            return { entry, receipt };
          }, context);
          adminGrants.delete(finished.id);
          alert = takeAlert(finished);
          if (receipt.status === 'stopped') alert = undefined;
          current = undefined;
          finishedRun = { conversation: owner.id, entry, receipt };
        }
        runConfig.release();
        if (queue.length) {
          const { id, author, content, images, options, handoff, target, notification } = queue[0];
          const usageScope = target?.conversation ?? root.id;
          const targetConversation = await conversation(usageScope);
          const baseline = await used(usageScope);
          const admitted = await root.commit(async tx => {
            const inbox = await tx.doc(InboxDoc, root.id);
            if (inbox.items.some(item => item.mode !== 'write')) {
              // Drain an inbox left by an older runner before admitting app follow-ups.
              await root.admit(tx, { type: 'continue' });
              await runConfig.pin(tx, root, (await tx.doc(LiveDoc, root.id)).run?.first);
              return;
            }
            const state = await tx.doc(RunQueue, root.id);
            const targetLive = await tx.doc(LiveDoc, targetConversation.id);
            const placed = Date.now();
            const submission = await targetConversation.admit(tx, {
              type: 'input', requestId: id, content, whenBusy: 'reject', onAbort: 'keep',
              entry: { kind: Prompt.kind, data: { id, author, ...(images ? { images } : {}) } },
            });
            await runConfig.pin(tx, targetConversation, targetLive.run!.first);
            await configure(tx, targetConversation.id, { tools: toolsFor(handoff, !handoff && !target && adminGrants.has(id), canNotify(notification)) });
            if (target) (await tx.doc(Thread, root.id, target.thread, null)).thread.status = 'running';
            const next = { id, options, submission, baseline, usageScope, placed, firstTask: targetLive.run!.taskId,
              ...(handoff ? { handoff } : {}), ...(target ? { target } : {}), ...(notification !== undefined ? { notification } : {}) };
            state.active = next;
            state.queue.shift();
            return next;
          }, context);
          if (admitted) current = await stats(admitted, baseline);
        }
      }
    } else if (!busy) runConfig.release();
    failed = false;
    if (!closed) {
      publish(finishedRun);
      alert?.();
    }
  }

  function schedule() {
    if (scheduled || closed) return;
    scheduled = true;
    void serialize(async () => {
      scheduled = false;
      await advance();
    }).catch(() => {
      if (closed) return;
      console.error('Run queue update failed');
      failed = true;
      publish();
    });
  }

  return {
    extension, handoffs, admin, toolsFor,
    get activeId() { return activeRun?.id; },
    get finishedRunId() { return finishedRunId; },
    currentFor(thread?: string) { return activeRun?.target?.thread === thread ? current : undefined; },
    get queue() { return queued; },
    get failed() { return failed; },
    get busy() { return activeRun !== undefined || legacyRunning || compacting; },
    get compacting() { return compacting; },
    thread,
    conversation,
    threadStatus({ thread }: ThreadRecord) {
      return activeRun?.target?.thread !== thread.id && queued.some(item => item.target?.thread === thread.id)
        ? { ...thread, status: 'running' as const } : thread;
    },
    async threads(automation: string) {
      const list = await harness.snapshot(ThreadIds, root.id, automation, context);
      const records = await Promise.all((list?.ids ?? []).slice().reverse().map(thread));
      return records.map(record => this.threadStatus(record!));
    },
    async attach(host: Harness, main: Conversation, directory: string | null, publish: typeof notify) {
      harness = host;
      root = main;
      cwd = directory;
      notify = publish;
      adopt(await read());
      const owner = await conversation(conversationId(activeRun));
      const live = (await harness.snapshot(LiveDoc, owner.id, context))!;
      if (activeRun || live.run) await runConfig.restore(harness, owner, live.run?.first);
      if (owner.id !== root.id) await root.configure({ tools: toolsFor() }, context);
      await owner.configure({ tools: toolsFor(activeRun?.handoff, false, !activeRun?.stop && canNotify(activeRun?.notification)) }, context);
    },
    async resume() {
      detach = harness.observeCommits({
        advance({ changes }) {
          for (const change of changes) {
            if (change.type === 'submission') {
              const { id, type, status, conversationId, requestId, entry } = change.value;
              if ((activeRun?.submission === id || (!activeRun && conversationId === root.id))
                  && type === 'input' && requestId !== undefined && entry !== undefined
                  && (status === 'done' || status === 'unanswered')) {
                // Only live settlements can alert. A receipt or recovery snapshot cannot replay one.
                settled = { id, answered: status === 'done', alert: completionFor(requestId) };
                schedule();
              }
            } else if (change.type === 'document') {
              if (change.kind === 'change' && change.record.kind === RunQueue.definition.kind) {
                adopt(change.value as RunState);
                schedule();
              } else if (change.kind === 'change' && change.record.kind === Thread.definition.kind) {
                const record = change.value as ThreadRecord;
                changedThreads.set(record.thread.id, record);
                schedule();
              } else if (change.record.kind === UsageDoc.definition.kind) schedule();
            } else if (change.type === 'task' && (change.value.kind === CompactionTask.definition.name
                || (change.value.state.status === 'terminal' && change.value.conversationId === conversationId(activeRun)))) schedule();
          }
        },
        end() {},
      }).detach;
      await serialize(advance);
    },
    close() {
      closed = true;
      detach?.();
    },
    async receipts(entries: readonly EntryRecord[]) {
      const result = new Map<number, RunStats>();
      await Promise.all(entries.map(async entry => {
        if (!Prompt.is(entry) && entry.model?.[0]?.role !== 'assistant') return;
        const saved = await harness.snapshot(RunReceipt, entry.conversationId, String(entry.id), context);
        if (saved) result.set(entry.id, saved);
      }));
      return result;
    },
    async submit(id: string, author: string, prepare: () => Promise<Pick<Pending, 'content' | 'images'>>, options: RunOptions = {}, handoff?: Handoff, threadId?: string, fresh?: ThreadSpec, adminGrant?: string, notification?: AutomationNotification) {
      const checked = validateOptions(options)!;
      if (notification !== undefined && (handoff || adminGrant || (threadId !== undefined && !fresh)
          || fresh?.automation === manualThreadSource || (notification !== 'off' && !canNotify(notification)))) {
        throw new Error('Invalid automation notification mode');
      }
      if (fresh !== undefined && (!fresh || typeof fresh.automation !== 'string' || !fresh.automation.trim()
          || typeof fresh.name !== 'string' || !fresh.name.trim() || (threadId !== undefined && threadId !== id))) {
        throw new Error('Invalid fresh thread');
      }
      const destination = fresh ? id : threadId;
      if (destination !== undefined && (typeof destination !== 'string' || !threadIdPattern.test(destination) || handoff || adminGrant)) {
        throw new Error('Invalid thread');
      }
      await serialize(async () => {
        const existing = await harness.snapshot(ThreadRequest, root.id, id, context);
        if (existing) {
          if (destination !== existing.thread) throw new Error('Submit ID belongs to another conversation');
          return;
        }
        const submitted = await root.commit(async tx => (await tx.submissionByRequest(root.id, id))
          || (await tx.doc(RunQueue, root.id)).queue.some(item => item.id === id), context);
        if (submitted) {
          if (destination !== undefined) throw new Error('Submit ID belongs to another conversation');
          return;
        }
        const known = destination && !fresh ? await thread(destination) : undefined;
        if (!fresh && destination !== undefined && !known) throw new Error('Unknown thread');
        const { content, images } = await prepare();
        await root.commit(async tx => {
          let target: Target | undefined;
          if (fresh) {
            const { automation, name } = fresh;
            const { id: conversation } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
            target = { thread: id, name, conversation };
            await configure(tx, conversation, { cwd, ...runConfig.orchestrator, tools: toolsFor() });
            await tx.doc(Thread, root.id, id, { conversation, thread: { id, automation, name, started: Date.now(), status: 'running' } });
            (await tx.doc(ThreadIds, root.id, automation, null)).ids.push(id);
            // No model contribution or head: this entry is only for chat rendering and paging.
            await tx.appendEntry(ThreadCard, root.id, { data: { id } });
          } else if (known) target = { thread: known.thread.id, name: known.thread.name, conversation: known.conversation };
          if (target) await tx.doc(ThreadRequest, root.id, id, target.thread);
          (await tx.doc(RunQueue, root.id)).queue.push({
            id, author, content, options: checked, ...(images?.length ? { images } : {}),
            ...(handoff ? { handoff } : {}), ...(target ? { target } : {}), ...(notification !== undefined ? { notification } : {}),
          });
        }, context);
        if (adminGrant && !handoff && destination === undefined) adminGrants.set(id, adminGrant);
      });
    },
    async control(id: string, action: RunAction) {
      await serialize(async () => {
        await root.commit(async tx => {
          const state = await tx.doc(RunQueue, root.id);
          if (action === 'cancel') {
            const index = state.queue.findIndex(item => item.id === id);
            const item = state.queue[index];
            const previous = await tx.submissionByRequest(root.id, id);
            if (previous?.status === 'unanswered' && previous.reason === 'cancelled') return;
            if (!item) throw new Error('Turn is not queued');
            // Keep the request ID without admitting the cancelled prompt to Durable's inbox.
            await tx.createSubmission({ conversationId: root.id, requestId: id, type: 'input', status: 'unanswered', reason: 'cancelled' });
            state.queue.splice(index, 1);
            if (item.target && item.target.thread === item.id) {
              (await tx.doc(Thread, root.id, item.target.thread, null)).thread.status = 'stopped';
            }
            return;
          }
          const run = state.active;
          if (run?.id !== id) throw new Error('Turn is not active');
          if (action === 'stop') run.stop = true;
          else {
            if (!(await tx.doc(LiveDoc, conversationId(run))).run) throw new Error('Turn is not active');
            run.finish = true;
          }
          if (run.target) (await tx.doc(Thread, root.id, run.target.thread, null)).thread.status = 'finishing';
        }, context);
        if (action !== 'finish') adminGrants.delete(id);
        await advance();
      });
    },
  };
}
