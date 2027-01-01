import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Models } from '@earendil-works/pi-ai/models';
import type { ProviderEvent, ProviderPrompt, ProviderRequest } from '../../packages/protocol/index.ts';

const configDir = join(homedir(), '.config/cloud-agents');
const deviceIdPath = join(configDir, 'device-id');

function getDeviceId() {
  try {
    return readFileSync(deviceIdPath, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const id = randomUUID();
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(deviceIdPath, id, { mode: 0o600, flag: 'wx' });
  return id;
}

export type ProviderInteraction = {
  signal: AbortSignal;
  prompt(prompt: ProviderPrompt, signal?: AbortSignal): Promise<string>;
  notify(event: ProviderEvent): void;
};

export async function loginProvider(models: Models, { provider, method, key }: ProviderRequest, { signal, prompt: ask, notify }: ProviderInteraction) {
  const apiKey = method === 'api_key' ? key?.trim() : undefined;
  if (method === 'api_key' && (!apiKey || /[^!-~]/.test(apiKey))) throw new Error('Enter a valid API key');
  try {
    await models.login(provider, method, {
      signal,
      async prompt({ signal: promptSignal, ...prompt }) {
        signal.throwIfAborted();
        promptSignal?.throwIfAborted();
        if (apiKey && prompt.type === 'secret') return apiKey;
        if (method !== 'oauth') throw new Error('This sign-in prompt is not supported');
        if (prompt.type !== 'select') return ask(prompt, promptSignal);
        const answer = await ask(prompt, promptSignal);
        if (!prompt.options.some(option => option.id === answer)) throw new Error('Invalid sign-in option');
        return answer;
      },
      notify(event) {
        if (method !== 'oauth' || signal.aborted) return;
        switch (event.type) {
          case 'device_code':
            notify({ status: 'code', url: event.verificationUri, code: event.userCode });
            break;
          case 'auth_url':
            notify({ status: 'url', url: event.url, instructions: event.instructions });
            break;
          case 'progress':
            notify({ status: 'progress', message: event.message });
            break;
          case 'info': {
            const links = (event.links ?? []).map(({ label, url }) => label ? `${label}: ${url}` : url);
            notify({ status: 'progress', message: [event.message, ...links].join('\n') });
            break;
          }
        }
      },
    }, method === 'oauth' ? { getDeviceId } : undefined);
  } catch {
    // Pi auth errors can include raw provider responses. Do not return or log them.
    throw new Error(method === 'oauth' ? 'OAuth sign-in failed' : 'Could not save the API key');
  }
}
