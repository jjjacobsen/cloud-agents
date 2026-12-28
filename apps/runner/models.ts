import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import { getSupportedThinkingLevels, isModelType, type Models, type Provider } from '@earendil-works/pi-ai/models';
import type { ModelRef } from '@earendil-works/pi-durable';
import { localProviderId, type ModelCatalog, type ModelChoice, type ProviderRequest } from '../../packages/protocol/index.ts';
import { modelsStore, withLiveCatalog } from './catalog.ts';
import { makeLocalModels } from './local-models.ts';
import { AgentCredentials, configDir, loginProvider, providerMethods, type ProviderInteraction } from './providers.ts';

export async function loadModelConfig(): Promise<ModelRef | undefined> {
  const path = join(configDir, 'model.json');
  if (!existsSync(path)) return undefined;
  const { provider, modelId } = JSON.parse(await readFile(path, 'utf8'));
  if (!provider || !modelId) throw new Error(`${path} requires a provider and modelId`);
  return { provider, modelId };
}

function supportsIsolatedAuth(model: Model<Api>) {
  // These SDKs can use ambient host credentials outside Pi's resolver.
  return model.api !== 'bedrock-converse-stream' && model.api !== 'google-vertex';
}

async function describeProvider(models: Models, provider: Provider) {
  const { id, name } = provider;
  const available = await models.getAllAvailable(id);
  const chat = available.filter(model => isModelType(model, 'chat')).filter(supportsIsolatedAuth);
  const images = provider.generateImages ? available.filter(model => isModelType(model, 'image')) : [];
  const classifiers = provider.classify ? available.filter(model => isModelType(model, 'classifier')) : [];
  return {
    provider: { id, name, ...providerMethods(provider), connected: available.length > 0 || Boolean(await models.checkAuth(id)) },
    imageModels: images.map(model => ({ provider: id, modelId: model.id })),
    classifierModels: classifiers.map(model => ({ provider: id, modelId: model.id })),
    models: chat.map(model => ({
      provider: id,
      id: model.id,
      levels: getSupportedThinkingLevels(model),
      contextWindow: model.contextWindow,
    })),
  };
}

export async function makeModelSelection(models: Models, { provider, modelId: defaultModel }: ModelRef) {
  const entries = await Promise.all(models.getProviders()
    .filter(item => item.auth.oauth?.login || item.refreshModels || item.getModels().some(supportsIsolatedAuth)
      || item.generateImages && models.getModelsOfType('image', item.id).length > 0
      || item.classify && models.getModelsOfType('classifier', item.id).length > 0)
    .map(item => describeProvider(models, item)));
  const catalog: ModelCatalog = {
    provider,
    defaultModel,
    models: entries.flatMap(entry => entry.models),
    imageModels: entries.flatMap(entry => entry.imageModels),
    classifierModels: entries.flatMap(entry => entry.classifierModels),
    providers: entries.map(entry => entry.provider).filter(p => p.apiKey || p.oauth || p.connected),
  };

  return {
    catalog,
    select(choice?: ModelChoice, inheritThinking = '') {
      if (!choice) return { model: { provider, modelId: defaultModel }, thinkingLevel: null };
      const { provider: selectedProvider = provider, modelId, thinking } = choice;
      const model = catalog.models.find(item => item.provider === selectedProvider && item.id === modelId);
      // Preserve a saved local choice after removal or a change to the advertised list.
      if (!model && selectedProvider !== localProviderId) throw new Error('Model selection is not in the runner catalog');
      if (thinking !== '' && !model?.levels.includes(thinking)) throw new Error('Thinking level is not supported by the selected model');
      const level = thinking || (model?.levels.includes(inheritThinking) ? inheritThinking : '');
      return { model: { provider: selectedProvider, modelId }, thinkingLevel: level === '' ? null : level as ModelThinkingLevel };
    },
  };
}

export async function authorize(models: Models, catalog: ModelCatalog, request: ProviderRequest | { method: 'refresh' }, interaction: ProviderInteraction) {
  const refresh = request.method === 'refresh';
  if (!refresh) {
    const provider = catalog.providers.find(entry => entry.id === request.provider);
    if (!provider || !(request.method === 'api_key' ? provider.apiKey : provider.oauth)) {
      throw new Error('Sign-in method is not supported by this provider');
    }
    await loginProvider(models, request, interaction);
  }
  const providers = refresh ? catalog.providers.filter(p => p.connected && p.id !== localProviderId).map(p => p.id) : [request.provider];
  const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(15_000)]);
  const { errors, aborted } = await models.refresh({ providers, force: true, signal });
  const entries = await Promise.all(providers.map(id => describeProvider(models, models.getProvider(id)!)));
  for (const { provider, models: chat, imageModels, classifierModels } of entries) {
    catalog.providers[catalog.providers.findIndex(p => p.id === provider.id)] = provider;
    catalog.models = [...catalog.models.filter(model => model.provider !== provider.id), ...chat];
    catalog.imageModels = [...(catalog.imageModels ?? []).filter(model => model.provider !== provider.id), ...imageModels];
    catalog.classifierModels = [...(catalog.classifierModels ?? []).filter(model => model.provider !== provider.id), ...classifierModels];
  }
  const failed = entries.filter(entry => errors.has(entry.provider.id)).map(entry => entry.provider.name);
  if (aborted || failed.length) {
    const reason = aborted ? 'Refresh timed out' : `Could not refresh ${failed.join(', ')}`;
    return (refresh ? '' : 'Credentials saved. ') + reason + '. Kept available models';
  }
}

export async function updateLocalCatalog(models: Models, catalog: ModelCatalog, local: ModelCatalog['local']) {
  catalog.local = local;
  catalog.providers = catalog.providers.filter(provider => provider.id !== localProviderId);
  catalog.models = catalog.models.filter(model => model.provider !== localProviderId);
  const provider = models.getProvider(localProviderId);
  if (provider) {
    const entry = await describeProvider(models, provider);
    catalog.providers.push(entry.provider);
    catalog.models.push(...entry.models);
  }
}

export async function makeRealModels(ref?: ModelRef) {
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
  const credentials = new AgentCredentials();
  const models = builtinModels({
    credentials,
    modelsStore,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  for (const provider of models.getProviders()) {
    if (!provider.refreshModels && provider.getModels().some(supportsIsolatedAuth)) models.setProvider(withLiveCatalog(provider));
  }
  const local = await makeLocalModels(models, credentials);
  await models.refresh({ signal: AbortSignal.timeout(15_000) });
  if (ref && ref.provider !== localProviderId) {
    const { provider, modelId } = ref;
    const model = models.getModel(provider, modelId);
    if (!model) throw new Error(`Unknown Pi chat model: ${provider}/${modelId}`);
    if (!supportsIsolatedAuth(model)) throw new Error(`Isolated credentials are not supported for ${provider}`);
  }
  return { models, local };
}
