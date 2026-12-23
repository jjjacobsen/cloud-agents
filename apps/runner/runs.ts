import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import type { JsonRepresentation } from '@earendil-works/chord/json';
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  CompactionTask, configure, defineDoc, defineDocFamily, defineEntry, defineExtension, GenerationTask, hook, InboxDoc, LiveDoc, UsageDoc,
  type Conversation, type EntryRecord, type Harness, type SubmissionId, type TaskId, type UserInput, type UsageState,
} from '@earendil-works/pi-durable';
import type { Handoff, RunAction } from '../../packages/protocol/index.ts';
import type { ImageRef } from '../../packages/protocol/media.ts';
import { validateOptions, type RunOptions, type RunStats } from '../../packages/protocol/runs.ts';
import { canSendHandoff, makeHandoffs, type HandoffSend } from './handoffs.ts';

export const Prompt = defineEntry<{ id?: string; author: string; images?: ImageRef[] }>('cloud.prompt');
export const earlyEnd = '[[cloud-run:done]]';
export const budgetPrefix = 'Cloud Agents run target: ';
export const finishPrefix = 'Cloud Agents final response: ';
const marker = /\s*\[\[cloud-run:done\]\]\s*$/;
export function runText(text: string) { return text.replace(marker, ''); }

type Counters = Pick<RunStats, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>;
type Pending = { id: string; author: string; content: JsonRepresentation<UserInput>; images?: ImageRef[]; options: RunOptions; handoff?: Handoff };
type Active = {
  id: string;
  options: RunOptions;
  handoff?: Handoff;
  submission: SubmissionId;
  firstTask: TaskId;
  placed: number;
  baseline: Counters;
  finish?: true;
  stop?: true;
  final?: { afterYield?: TaskId };
};
type RunState = { queue: Pending[]; active?: Active };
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

export type CompletionFor = (id: string) => (() => void) | undefined;

export function makeRuns(completionFor: CompletionFor, sendHandoff?: HandoffSend) {
  let harness: Harness;
  let root: Conversation;
  let notify: () => void;
  let detach: (() => void) | undefined;
  let closed = false;
  let scheduled = false;
  let sequence = Promise.resolve();
  let current: RunStats | undefined;
  let settled: { id: SubmissionId; answered: boolean; alert?: () => void } | undefined;
  let failed = false;
  let queued: { id: string; text: string }[] = [];
  const recent = new Map<number, RunStats>();

  function serialize<T>(work: () => Promise<T>) {
    const result = sequence.then(work);
    sequence = result.then(() => {}, () => {});
    return result;
  }

  function read(ctx: Context = context) { return harness.snapshot(RunQueue, root.id, ctx); }
  const handoffs = makeHandoffs(async ({ conversationId, taskId }, ctx) => {
    if (conversationId !== root?.id) return;
    const active = (await read(ctx))?.active;
    if (!active?.handoff || active.stop) return;
    const live = await harness.snapshot(LiveDoc, root.id, ctx);
    if (!live?.run?.inputs.includes(active.submission)) return;
    if (live.run.taskId !== taskId && !live.tools?.some(tool => tool.taskId === taskId)) return;
    return { id: active.id, handoff: active.handoff };
  }, sendHandoff);
  function toolsFor(handoff?: Handoff) {
    return canSendHandoff(handoff) ? null : handoffs.tools;
  }
  async function used(ctx: Context = context) { return sum(await harness.usage(ctx)); }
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
      return true;
    }, ctx);
  }

  const extension = defineExtension({
    name: 'cloud-runs',
    hooks: [hook(GenerationTask, {
      async beforeRequest({ messages }, api, ctx) {
        if (api.conversationId !== root?.id) return;
        const active = (await read(ctx))?.active;
        if (!active || active.stop) return;
        const { options, final } = active;
        let finishing = false;
        if (final && final.afterYield !== api.taskId) {
          finishing = !messages.some(message => message.role === 'user' && message.content === finishInstruction(options));
        } else if (!final && active.finish) finishing = await beginFinal(active, {}, ctx);
        else if (target(options)) {
          const progress = budget(await stats(active, await used(ctx), ctx), api.now())!;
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
        if (api.conversationId !== root?.id) return;
        const active = (await read(ctx))?.active;
        if (!active || active.stop) return;
        const { options, final } = active;
        if (final) {
          // Recovery can retry the yielding generation before it commits the continuation.
          if (final.afterYield === api.taskId) return { kind: 'continue', continue: finishInstruction(options) };
          return;
        }
        if (target(options) && !active.finish) {
          // onYield runs before Durable adds this answer to the usage ledger.
          const progress = budget(await stats(active, await used(ctx), ctx), api.now(), answer.usage)!;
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
    return alert;
  }

  async function advance() {
    if (closed) return;
    let { queue, active } = await read() ?? { queue: [] };
    let live = (await harness.snapshot(LiveDoc, root.id, context))!;
    if (active?.stop) {
      if (current?.id === active.id) {
        current = { ...current, status: 'finishing' };
        notify();
      }
      // App follow-ups are not in Durable's inbox, which Conversation.abort withdraws.
      await root.abort(context, { background: true });
      live = (await harness.snapshot(LiveDoc, root.id, context))!;
    }
    // Finish accounting for background compactions, including those in workers, before the next baseline.
    const compacting = !live.run && (active || queue.length > 0) && (await harness.inspect(context)).tasks.some(
      ({ record }) => record.kind === CompactionTask.definition.name,
    );
    const busy = live.run || compacting;
    let alert = compacting && active && !active.stop && settled?.answered ? takeAlert(active) : undefined;
    if (active || (!busy && queue.length)) {
      const total = await used();
      current = active && await stats(active, total);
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
            if (entry !== undefined) await tx.doc(RunReceipt, root.id, String(entry), receipt);
            if (finished.handoff) await configure(tx, root.id, { tools: handoffs.tools });
            delete (await tx.doc(RunQueue, root.id)).active;
            return { entry, receipt };
          }, context);
          if (entry !== undefined) recent.set(entry, receipt);
          alert = takeAlert(finished);
          if (receipt.status === 'stopped') alert = undefined;
          current = undefined;
        }
        if (queue.length) {
          const { id, author, content, images, options, handoff } = queue[0];
          active = await root.commit(async tx => {
            const inbox = await tx.doc(InboxDoc, root.id);
            if (inbox.items.some(item => item.mode !== 'write')) {
              // Drain an inbox left by an older runner before admitting app follow-ups.
              await root.admit(tx, { type: 'continue' });
              return;
            }
            const state = await tx.doc(RunQueue, root.id);
            const live = await tx.doc(LiveDoc, root.id);
            const placed = Date.now();
            const submission = await root.admit(tx, {
              type: 'input', requestId: id, content, whenBusy: 'reject', onAbort: 'keep',
              entry: { kind: Prompt.kind, data: { id, author, ...(images ? { images } : {}) } },
            });
            if (handoff) await configure(tx, root.id, { tools: toolsFor(handoff) });
            const next = { id, options, submission, baseline: total, placed, firstTask: live.run!.taskId, ...(handoff ? { handoff } : {}) };
            state.active = next;
            state.queue.shift();
            return next;
          }, context);
          if (active) current = await stats(active, total);
        }
      }
    }
    queue = (await read())?.queue ?? [];
    queued = queue.map(({ id, author, content }) => ({ id, text: `${author}: ${contentText(content)}` }));
    failed = false;
    if (!closed) {
      notify();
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
      notify();
    });
  }

  return {
    extension, handoffs,
    get current() { return current; },
    get queue() { return queued; },
    get failed() { return failed; },
    get recent(): ReadonlyMap<number, RunStats> { return recent; },
    async attach(host: Harness, conversation: Conversation, publish: () => void) {
      harness = host;
      root = conversation;
      notify = publish;
      await root.configure({ tools: toolsFor((await read())?.active?.handoff) }, context);
    },
    async resume() {
      detach = harness.observeCommits({
        advance({ changes }) {
          for (const change of changes) {
            if (change.type === 'submission') {
              const { id, type, status, conversationId, requestId, entry } = change.value;
              if (conversationId === root.id && type === 'input' && requestId !== undefined && entry !== undefined
                  && (status === 'done' || status === 'unanswered')) {
                // Only live settlements can alert. A receipt or recovery snapshot cannot replay one.
                settled = { id, answered: status === 'done', alert: completionFor(requestId) };
                schedule();
              }
            } else if (change.type === 'document') {
              if (change.record.kind === UsageDoc.definition.kind || change.record.kind === RunQueue.definition.kind) schedule();
            } else if (change.type === 'task' && change.value.state.status === 'terminal'
                && (change.value.kind === CompactionTask.definition.name || change.value.conversationId === root.id)) schedule();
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
        const saved = await harness.snapshot(RunReceipt, root.id, String(entry.id), context);
        if (saved) result.set(entry.id, saved);
      }));
      return result;
    },
    async preload(entries: readonly EntryRecord[]) {
      for (const [id, receipt] of await this.receipts(entries)) recent.set(id, receipt);
    },
    prune(first: number | undefined) {
      if (first === undefined) return;
      for (const id of recent.keys()) if (id < first) recent.delete(id);
    },
    async submit(id: string, author: string, prepare: () => Promise<Pick<Pending, 'content' | 'images'>>, options: RunOptions = {}, handoff?: Handoff) {
      const checked = validateOptions(options)!;
      await serialize(async () => {
        const submitted = await root.commit(async tx => (await tx.submissionByRequest(root.id, id))
          || (await tx.doc(RunQueue, root.id)).queue.some(item => item.id === id), context);
        if (submitted) return;
        const { content, images } = await prepare();
        await root.commit(async tx => {
          (await tx.doc(RunQueue, root.id)).queue.push({
            id, author, content, options: checked, ...(images?.length ? { images } : {}), ...(handoff ? { handoff } : {}),
          });
        }, context);
      });
    },
    async control(id: string, action: RunAction) {
      await serialize(async () => {
        await root.commit(async tx => {
          const state = await tx.doc(RunQueue, root.id);
          if (action === 'cancel') {
            const previous = await tx.submissionByRequest(root.id, id);
            if (previous?.status === 'unanswered' && previous.reason === 'cancelled') return;
            const index = state.queue.findIndex(item => item.id === id);
            if (index < 0) throw new Error('Turn is not queued');
            // Keep the request ID without admitting the cancelled prompt to Durable's inbox.
            await tx.createSubmission({ conversationId: root.id, requestId: id, type: 'input', status: 'unanswered', reason: 'cancelled' });
            state.queue.splice(index, 1);
            return;
          }
          const run = state.active;
          if (run?.id !== id) throw new Error('Turn is not active');
          if (action === 'stop') run.stop = true;
          else {
            if (!(await tx.doc(LiveDoc, root.id)).run) throw new Error('Turn is not active');
            run.finish = true;
          }
        }, context);
        await advance();
      });
    },
  };
}
