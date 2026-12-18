import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineDoc, defineExtension, GenerationTask, hook, LiveDoc, type Conversation, type EntryId, type Harness, type LiveState } from '@earendil-works/pi-durable';
import type { RunnerConfig } from '../../packages/protocol/index.ts';

const RunProfile = defineDoc<{ first?: EntryId; config?: RunnerConfig }>({
  kind: 'cloud.run-profile',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({}),
  checkpointWhen: () => true,
});

export function makeProfile(initialConfig: RunnerConfig) {
  let next = initialConfig;
  let active = next;
  let root: Conversation;
  let run: LiveState['run'];
  let saved: { first?: EntryId; config?: RunnerConfig } | undefined;

  function track(live: Readonly<LiveState>) {
    // Pi changes taskId between tool rounds, but first stays fixed for the run.
    if (Boolean(live.run) !== Boolean(run) || live.run?.first !== run?.first) active = next;
    run = live.run;
  }

  return {
    extension: defineExtension({
      name: 'cloud-profile',
      sections: [{ key: 'cloud-profile', tag: false, render: () => `Your agent name is ${active.name}.\n\n${active.instructions}` }],
      hooks: [hook(GenerationTask, {
        async beforeRequest(_request, api, ctx) {
          if (api.conversationId !== root.id || !run) return undefined;
          const { first } = run;
          const config = active;
          if (saved?.config === config && saved.first === first) return undefined;
          // Keep the pinned profile if this run resumes after a restart.
          await root.commit(async tx => {
            const profile = await tx.doc(RunProfile, root.id);
            if (first === undefined) delete profile.first;
            else profile.first = first;
            profile.config = config;
          }, ctx);
          saved = { first, config };
          return undefined;
        },
      })],
    }),
    get coding() { return active.coding; },
    async attach(harness: Harness, conversation: Conversation) {
      root = conversation;
      saved = await harness.snapshot(RunProfile, root.id, context);
      // Observe on the commit line, before Pi schedules the next queued run.
      const observation = (await harness.observeDoc(LiveDoc, root.id, {
        advance(call) { if (call.kind === 'value') track(call.value); },
        end() {},
      }, context))!;
      track(observation.value);
      if (run && saved?.config && saved.first === run.first) active = saved.config;
    },
    configure(config: RunnerConfig) {
      next = config;
      if (!run) active = next;
    },
  };
}
