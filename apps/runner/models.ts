import { getSupportedThinkingLevels, type Models, type MutableModels } from '@earendil-works/pi-ai/models';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import type { ModelRef } from '@earendil-works/pi-durable';
import type { ModelCatalog, ModelChoice } from '../../packages/protocol/index.ts';
import { brokerCatalogAvailable, syncBrokerModels } from './broker-models.ts';

function describe(models: Models, connected: boolean) {
  return {
    providers: models.getProviders().map(({ id, name }) => ({ id, name, connected })),
    models: connected ? models.getModels().map(model => ({
      provider: model.provider, id: model.id, levels: getSupportedThinkingLevels(model), contextWindow: model.contextWindow,
    })) : [],
    imageModels: connected ? models.getModelsOfType('image').map(model => ({ provider: model.provider, modelId: model.id })) : [],
    classifierModels: connected ? models.getModelsOfType('classifier').map(model => ({ provider: model.provider, modelId: model.id })) : [],
  };
}

export function makeModelSelection(models: MutableModels, demo?: ModelRef) {
  const catalog: ModelCatalog = { provider: demo?.provider ?? '', defaultModel: demo?.modelId ?? '', ...describe(models, Boolean(demo)) };
  return {
    catalog,
    update() {
      syncBrokerModels(models);
      Object.assign(catalog, describe(models, brokerCatalogAvailable()));
    },
    select(choice?: ModelChoice, inheritThinking = '') {
      if (demo) return { model: demo, thinkingLevel: null };
      const { provider = '', modelId = '', thinking = '' } = choice ?? {};
      // Keep saved references when the selected model or connection is unavailable.
      const model = models.getModel(provider, modelId);
      const levels = model ? getSupportedThinkingLevels(model) : MODEL_THINKING_LEVELS;
      const level = levels.find(level => level === thinking) ?? levels.find(level => level === inheritThinking);
      return { model: { provider, modelId }, thinkingLevel: level ?? null };
    },
  };
}
