import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AuthOperationOptions, Credential, CredentialStore } from '@earendil-works/pi-ai';
import type { Models, Provider } from '@earendil-works/pi-ai/models';
import type { ProviderEvent, ProviderRequest } from '../../packages/protocol/index.ts';

export const configDir = join(homedir(), '.config/cloud-agents');
const authPath = join(configDir, 'auth.json');

async function readAuth(): Promise<Record<string, Credential>> {
  let text;
  try {
    text = await readFile(authPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    // Parse errors can include a credential.
    throw new Error(`Invalid JSON in ${authPath}`);
  }
}

async function writeAuth(auth: Record<string, Credential>) {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const temp = join(configDir, `auth-${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(auth, null, 2), { mode: 0o600, flag: 'wx' });
    await rename(temp, authPath);
  } finally {
    await rm(temp, { force: true });
  }
}

export class AgentCredentials implements CredentialStore {
  private pending = Promise.resolve();

  async read(provider: string, options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return (await readAuth())[provider];
  }

  async list(options?: AuthOperationOptions) {
    options?.signal?.throwIfAborted();
    return Object.entries(await readAuth()).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  // All providers share one file. Serialize login and refresh through the same store.
  private mutate<T>(update: (auth: Record<string, Credential>) => Promise<T>, options?: AuthOperationOptions) {
    const task = this.pending.then(async () => {
      options?.signal?.throwIfAborted();
      const auth = await readAuth();
      options?.signal?.throwIfAborted();
      return update(auth);
    });
    this.pending = task.then(() => {}, () => {});
    return task;
  }

  modify(provider: string, update: (current?: Credential) => Promise<Credential | undefined>, options?: AuthOperationOptions) {
    return this.mutate(async auth => {
      const current = auth[provider];
      const next = await update(current);
      options?.signal?.throwIfAborted();
      if (next === undefined) return current;
      auth[provider] = next;
      await writeAuth(auth);
      return next;
    }, options);
  }

  delete(provider: string, options?: AuthOperationOptions) {
    return this.mutate(async auth => {
      delete auth[provider];
      await writeAuth(auth);
    }, options);
  }
}

export function providerMethods({ id, auth }: Provider) {
  // These providers need additional account or endpoint settings, not just a key.
  const needsConfig = id === 'azure' || id === 'cloudflare-ai-gateway' || id === 'cloudflare-workers-ai';
  return { apiKey: !needsConfig && Boolean(auth.apiKey?.login), oauth: id === 'openai-codex' && Boolean(auth.oauth) };
}

export async function loginProvider(models: Models, { provider, method, key }: ProviderRequest, notify: (event: ProviderEvent) => void, signal: AbortSignal) {
  const apiKey = method === 'api_key' ? key?.trim() : undefined;
  if (method === 'api_key' && (!apiKey || /[^!-~]/.test(apiKey))) throw new Error('Enter a valid API key');
  try {
    await models.login(provider, method, {
      signal,
      async prompt(prompt) {
        if (method === 'oauth' && prompt.type === 'select') return 'device_code';
        if (apiKey && prompt.type === 'secret') return apiKey;
        throw new Error('This sign-in prompt is not supported');
      },
      notify(event) {
        if (method === 'oauth' && event.type === 'device_code') {
          notify({ status: 'code', url: event.verificationUri, code: event.userCode });
        }
      },
    });
  } catch {
    // Pi auth errors can include raw provider responses. Do not return or log them.
    throw new Error(method === 'oauth' ? 'OpenAI Codex device sign-in failed' : 'Could not save the API key');
  }
}
