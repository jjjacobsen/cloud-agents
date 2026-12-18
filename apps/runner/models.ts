import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { InMemoryCredentialStore, type AuthOperationOptions, type Credential, type Model, type Api } from '@earendil-works/pi-ai';
import { getSupportedThinkingLevels, type Models } from '@earendil-works/pi-ai/models';
import type { ModelRef } from '@earendil-works/pi-durable';
import type { ModelCatalog, ModelChoice } from '../../packages/protocol/index.ts';

const configDir = join(homedir(), '.config/cloud-agents');
const authPath = join(configDir, 'auth.json');

async function readAuth(): Promise<Record<string, Credential>> {
  const text = await readFile(authPath, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    // JSON parse errors can include part of the credential file.
    throw new Error(`Invalid JSON in ${authPath}`);
  }
}

// Keep Pi's per-provider serialization and persist refreshed OAuth tokens.
class AgentCredentials extends InMemoryCredentialStore {
  async load(provider: string) {
    const credential = (await readAuth())[provider];
    if (!credential) throw new Error(`No credentials for ${provider} in ${authPath}`);
    await super.modify(provider, async () => credential);
    return credential;
  }

  override modify(provider: string, update: (current?: Credential) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return super.modify(provider, async current => {
      const next = await update(current);
      if (next) {
        const auth = await readAuth();
        auth[provider] = next;
        const temp = `${authPath}.tmp`;
        await writeFile(temp, JSON.stringify(auth, null, 2), { mode: 0o600 });
        await rename(temp, authPath);
      }
      return next;
    }, options);
  }
}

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

export async function makeModelSelection(models: Models, { provider, modelId: defaultModel }: ModelRef) {
  const catalog = {
    provider,
    defaultModel,
    models: (await models.getAvailable(provider)).filter(supportsIsolatedAuth)
      .map(model => ({ id: model.id, levels: getSupportedThinkingLevels(model) })),
  } satisfies ModelCatalog;

  return {
    catalog,
    select(choice?: ModelChoice) {
      if (!choice) return { model: { provider, modelId: defaultModel }, thinkingLevel: null };
      const { modelId, thinking } = choice;
      const model = catalog.models.find(item => item.id === modelId);
      if (!model) throw new Error('Model selection is not in the runner catalog');
      const thinkingLevel = model.levels.find(level => level === thinking);
      if (thinking !== '' && !thinkingLevel) throw new Error('Thinking level is not supported by the selected model');
      return { model: { provider, modelId }, thinkingLevel: thinkingLevel ?? null };
    },
  };
}

export async function makeRealModels({ provider, modelId }: ModelRef) {
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
  const credentials = new AgentCredentials();
  const models = builtinModels({
    credentials,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  const model = models.getModel(provider, modelId);
  if (!model) throw new Error(`Unknown Pi chat model: ${provider}/${modelId}`);
  if (!supportsIsolatedAuth(model)) {
    throw new Error(`Isolated credentials are not supported for ${provider}`);
  }
  const credential = await credentials.load(provider);
  const auth = await models.getAuth(model);
  if (!auth || (credential.type === 'api_key' && (!credential.key || auth.auth.apiKey !== credential.key))) {
    throw new Error(`Check credentials for ${provider} in ${authPath}`);
  }
  return models;
}
