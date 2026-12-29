import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

async function readConfig() {
  let source: string;
  try {
    source = await readFile(join(homedir(), '.config/cloud-agents/access-group.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('Could not read Access group broker configuration');
  }

  try {
    const config: unknown = JSON.parse(source);
    if (!config || typeof config !== 'object' || Object.keys(config).length !== 2 ||
      !('url' in config) || typeof config.url !== 'string' ||
      !('token' in config) || typeof config.token !== 'string' || !/^[a-zA-Z0-9._~+/-]+=*$/.test(config.token)) {
      throw new Error();
    }
    const url = new URL(config.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port === '0' || url.href !== `${url.origin}/invite`) {
      throw new Error();
    }
    return { url, token: config.token };
  } catch {
    throw new Error('Invalid Access group broker configuration');
  }
}

export async function allowInvite(email: string): Promise<void> {
  const config = await readConfig();
  if (!config) return;

  const body = JSON.stringify({ email });
  await new Promise<void>((resolve, reject) => {
    // Direct loopback connection, without the global HTTP agent or redirects.
    const post = request(config.url, {
      method: 'POST', agent: false, signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, response => {
      response.destroy();
      if (response.statusCode === 204) resolve();
      else reject();
    });
    post.once('error', reject).end(body);
  }).catch(() => {
    throw new Error('Could not allow invitation through Cloudflare Access');
  });
}
