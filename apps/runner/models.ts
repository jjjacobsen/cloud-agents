import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { InMemoryCredentialStore, type AuthOperationOptions, type Credential } from '@earendil-works/pi-ai';
import type { ModelRef } from '@earendil-works/pi-durable';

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

export async function makeRealModels({ provider, modelId }: ModelRef) {
  const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
  const credentials = new AgentCredentials();
  const models = builtinModels({
    credentials,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  const model = models.getModel(provider, modelId);
  if (!model) throw new Error(`Unknown Pi chat model: ${provider}/${modelId}`);
  // These SDKs can use ambient host credentials outside Pi's resolver.
  if (model.api === 'bedrock-converse-stream' || model.api === 'google-vertex') {
    throw new Error(`Isolated credentials are not supported for ${provider}`);
  }
  const credential = await credentials.load(provider);
  const auth = await models.getAuth(model);
  if (!auth || (credential.type === 'api_key' && (!credential.key || auth.auth.apiKey !== credential.key))) {
    throw new Error(`Check credentials for ${provider} in ${authPath}`);
  }
  return models;
}
