import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import { configure, defineDoc, defineExtension, LiveDoc, type Agent, type AgentChange, type Conversation, type EntryId, type Harness, type LiveState, type RegistrySnapshot } from '@earendil-works/pi-durable';
import type { ModelChoice, RunnerConfig } from '../../packages/protocol/index.ts';

const RunConfig = defineDoc<{ first?: EntryId; config?: RunnerConfig }>({
  // Keep the stored key so an active run resumes with its pinned configuration.
  kind: 'cloud.run-profile',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({}),
  checkpointWhen: () => true,
});

type AgentResolver = {
  resolveAgent(id: Conversation['id'], registry: RegistrySnapshot | undefined, ctx: Context): Promise<Agent>;
};

export function makeRunConfig(initialConfig: RunnerConfig, selectModel: (choice?: ModelChoice) => AgentChange) {
  function resolve(config: RunnerConfig) {
    const orchestrator = selectModel(config.orchestrator);
    const worker = config.worker;
    return {
      config, orchestrator,
      worker: worker && selectModel({
        provider: worker.modelId ? worker.provider : orchestrator.model!.provider,
        modelId: worker.modelId || orchestrator.model!.modelId,
        thinking: worker.thinking || config.orchestrator?.thinking || '',
      }),
    };
  }

  let next = resolve(initialConfig);
  let active = next;
  let run: LiveState['run'];

  function pin(root: Conversation, first: EntryId | undefined, pinned: typeof active) {
    return root.commit(async tx => {
      await configure(tx, root.id, pinned.orchestrator);
      const saved = await tx.doc(RunConfig, root.id);
      if (first === undefined) delete saved.first;
      else saved.first = first;
      saved.config = pinned.config;
    }, context);
  }

  return {
    extension: defineExtension({
      // Stored conversations can select this extension by name.
      name: 'cloud-profile',
      sections: [{ key: 'cloud-profile', tag: false, render: () => `Your agent name is ${active.config.name}.\n\n${active.config.instructions}` }],
    }),
    get orchestrator() { return active.orchestrator; },
    get worker() { return active.worker; },
    get image() { return active.config.image; },
    async attach(harness: Harness, root: Conversation) {
      let pending: Promise<void> | undefined;
      // Pi Durable 1.10 has no hook before model selection. Wait for the pin at its agent read,
      // since a generation can resolve a cached agent while our commit is still publishing.
      const host = harness as Harness & AgentResolver;
      const resolveAgent = host.resolveAgent.bind(host);
      host.resolveAgent = async (id, registry, ctx) => {
        if (id === root.id) await pending;
        return resolveAgent(id, registry, ctx);
      };
      const saved = await harness.snapshot(RunConfig, root.id, context);
      const observation = (await harness.observeDoc(LiveDoc, root.id, {
        advance(call) {
          if (call.kind !== 'value') return;
          const previous = run;
          run = call.value.run;
          // A new generation task can also be the next tool round of the same run.
          if (Boolean(run) === Boolean(previous) && run?.first === previous?.first) return;
          active = next;
          if (!run) return;
          const { first } = run;
          const pinned = active;
          // Do not call the Session from its synchronous observer.
          pending = Promise.resolve().then(() => pin(root, first, pinned));
          void pending.catch(console.error);
        },
        end() {},
      }, context))!;
      run = observation.value.run;
      if (run && saved?.config && saved.first === run.first) active = resolve(saved.config);
      else if (run) await pin(root, run.first, active);
    },
    configure(config: RunnerConfig) {
      next = resolve(config);
      if (!run) active = next;
    },
  };
}
