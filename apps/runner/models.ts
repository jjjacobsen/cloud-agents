import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnyModel, Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import { getSupportedThinkingLevels, isModelType, type Models, type MutableModels, type Provider } from '@earendil-works/pi-ai/models';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import type { ModelRef } from '@earendil-works/pi-durable';
import { legacyBrokerProviders, localProviderId, type CredentialDisconnectRequest, type ModelCatalog, type ModelChoice, type ProviderRequest } from '../../packages/protocol/index.ts';
import { brokerCatalogAvailable, isBrokerProvider, syncBrokerModels } from './broker-models.ts';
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
  if (isBrokerProvider(provider.id)) return describeBrokerProvider(provider, brokerCatalogAvailable());
  const available = await models.getAllAvailable(provider.id);
  return describeAvailable(provider, available, available.length > 0 || Boolean(await models.checkAuth(provider.id)));
}

function describeBrokerProvider(provider: Provider, online: boolean) {
  return describeAvailable(provider, online ? provider.getAllModels!() : [], online);
}

function describeAvailable(provider: Provider, available: readonly AnyModel[], connected: boolean) {
  const { id, name } = provider;
  const chat = available.filter(model => isModelType(model, 'chat')).filter(model => isBrokerProvider(id) || supportsIsolatedAuth(model));
  const images = provider.generateImages ? available.filter(model => isModelType(model, 'image')) : [];
  const classifiers = provider.classify ? available.filter(model => isModelType(model, 'classifier')) : [];
  return {
    provider: { id, name, ...providerMethods(provider), connected },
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
    .filter(item => isBrokerProvider(item.id) || item.auth.oauth?.login || item.refreshModels || item.getModels().some(supportsIsolatedAuth)
      || item.generateImages && models.getModelsOfType('image', item.id).length > 0
      || item.classify && models.getModelsOfType('classifier', item.id).length > 0)
    .map(item => describeProvider(models, item)));
  const catalog: ModelCatalog = {
    provider,
    defaultModel,
    models: entries.flatMap(entry => entry.models),
    imageModels: entries.flatMap(entry => entry.imageModels),
    classifierModels: entries.flatMap(entry => entry.classifierModels),
    providers: entries.map(entry => entry.provider).filter(p => p.apiKey || p.oauth || p.connected || isBrokerProvider(p.id)),
  };

  return {
    catalog,
    select(choice?: ModelChoice, inheritThinking = '') {
      if (!choice) return { model: { provider, modelId: defaultModel }, thinkingLevel: null };
      const { provider: selectedProvider = provider, modelId, thinking } = choice;
      // The web host validates new choices. Keep saved refs when their model or credential is absent.
      const model = models.getModel(selectedProvider, modelId);
      const levels: readonly string[] = model ? getSupportedThinkingLevels(model) : MODEL_THINKING_LEVELS;
      const level = levels.includes(thinking) ? thinking : levels.includes(inheritThinking) ? inheritThinking : '';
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
  const providers = refresh ? catalog.providers.filter(p => p.connected && p.id !== localProviderId && !isBrokerProvider(p.id)).map(p => p.id) : [request.provider];
  const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(15_000)]);
  const { errors, aborted } = await models.refresh({ providers, force: true, signal });
  const entries = await Promise.all(providers.map(id => describeProvider(models, models.getProvider(id)!)));
  for (const entry of entries) updateProviderCatalog(catalog, entry);
  const failed = entries.filter(entry => errors.has(entry.provider.id)).map(entry => entry.provider.name);
  if (aborted || failed.length) {
    const reason = aborted ? 'Refresh timed out' : `Could not refresh ${failed.join(', ')}`;
    return (refresh ? '' : 'Credentials saved. ') + reason + '. Kept available models';
  }
}

function updateProviderCatalog(catalog: ModelCatalog, { provider, models, imageModels, classifierModels }: ReturnType<typeof describeAvailable>) {
  catalog.providers[catalog.providers.findIndex(p => p.id === provider.id)] = provider;
  catalog.models = [...catalog.models.filter(model => model.provider !== provider.id), ...models];
  catalog.imageModels = [...(catalog.imageModels ?? []).filter(model => model.provider !== provider.id), ...imageModels];
  catalog.classifierModels = [...(catalog.classifierModels ?? []).filter(model => model.provider !== provider.id), ...classifierModels];
}

export class CredentialDisconnectError extends Error {}

export async function disconnectCredential(models: Models, credentials: AgentCredentials, catalog: ModelCatalog,
  { provider, confirmed }: CredentialDisconnectRequest, signal: AbortSignal, checkSelection: () => void) {
  const entry = models.getProvider(provider);
  if (confirmed !== true || !legacyBrokerProviders.includes(provider) || !entry || !catalog.providers.some(item => item.id === provider)) {
    throw new CredentialDisconnectError('Choose a supported VM-local provider and confirm disconnection');
  }
  if (!(await credentials.list({ signal })).some(item => item.providerId === provider)) {
    throw new CredentialDisconnectError('This provider has no saved VM-local credential');
  }
  checkSelection();
  await models.logout(provider, { signal });
  updateProviderCatalog(catalog, await describeProvider(models, entry));
  return 'Saved VM-local credential deleted. The provider did not revoke it';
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

export function updateBrokerCatalog(models: MutableModels, catalog: ModelCatalog) {
  const online = brokerCatalogAvailable();
  const entries = syncBrokerModels(models).map(provider => describeBrokerProvider(provider, online));
  catalog.providers = [...catalog.providers.filter(item => !isBrokerProvider(item.id)), ...entries.map(entry => entry.provider)];
  catalog.models = [...catalog.models.filter(item => !isBrokerProvider(item.provider)), ...entries.flatMap(entry => entry.models)];
  catalog.imageModels = [...(catalog.imageModels ?? []).filter(item => !isBrokerProvider(item.provider)), ...entries.flatMap(entry => entry.imageModels)];
  catalog.classifierModels = [...(catalog.classifierModels ?? []).filter(item => !isBrokerProvider(item.provider)), ...entries.flatMap(entry => entry.classifierModels)];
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
  syncBrokerModels(models);
  if (ref && ref.provider !== localProviderId && !isBrokerProvider(ref.provider)) {
    const { provider, modelId } = ref;
    const model = models.getModel(provider, modelId);
    if (!model) throw new Error(`Unknown Pi chat model: ${provider}/${modelId}`);
    if (!supportsIsolatedAuth(model)) throw new Error(`Isolated credentials are not supported for ${provider}`);
  }
  return { models, local, credentials };
}
