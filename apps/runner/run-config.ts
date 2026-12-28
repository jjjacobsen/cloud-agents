import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { configure, defineDoc, defineExtension, type AgentChange, type Conversation, type EntryId, type Harness, type Tx } from '@earendil-works/pi-durable';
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

export function makeRunConfig(initialConfig: RunnerConfig, selectModel: (choice?: ModelChoice, inheritThinking?: string) => AgentChange) {
  function resolve(config: RunnerConfig) {
    const orchestrator = selectModel(config.orchestrator);
    const worker = config.worker;
    return {
      config, orchestrator,
      worker: worker && selectModel({
        provider: worker.modelId ? worker.provider : orchestrator.model!.provider,
        modelId: worker.modelId || orchestrator.model!.modelId,
        thinking: worker.thinking,
      }, orchestrator.thinkingLevel ?? ''),
    };
  }

  let next = resolve(initialConfig);
  let pinned: typeof next | undefined;

  return {
    extension: defineExtension({
      // Stored conversations can select this extension by name.
      name: 'cloud-profile',
      sections: [{ key: 'cloud-profile', tag: false, render: () => {
        const { name, instructions } = (pinned ?? next).config;
        return `Your agent name is ${name}.\n\n${instructions}`;
      } }],
    }),
    get orchestrator() { return (pinned ?? next).orchestrator; },
    get worker() { return (pinned ?? next).worker; },
    get image() { return (pinned ?? next).config.image; },
    get instructions() { return (pinned ?? next).config.instructions; },
    get classifier() { return (pinned ?? next).config.classifier; },
    async restore(harness: Harness, target: Conversation, first?: EntryId) {
      const saved = await harness.snapshot(RunConfig, target.id, context);
      if (saved?.config && (first === undefined || first === saved.first)) pinned = resolve(saved.config);
      else await target.commit(tx => this.pin(tx, target, first), context);
    },
    async pin(tx: Tx, target: Conversation, first?: EntryId) {
      // Pin before the admission commit is published and the scheduler can start a generation.
      pinned = next;
      await configure(tx, target.id, pinned.orchestrator);
      const saved = await tx.doc(RunConfig, target.id);
      if (first === undefined) delete saved.first;
      else saved.first = first;
      saved.config = pinned.config;
    },
    release() { pinned = undefined; },
    configure(config: RunnerConfig) { next = resolve(config); },
  };
}
