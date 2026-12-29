import { get, type IncomingMessage } from 'node:http';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { WebAppRequest, WebAppResult } from '../../packages/protocol/index.ts';
import { makeGuestTools } from './tools.ts';

const slug = /^[a-z][a-z0-9-]{0,47}$/;
const settingsPath = '/home/agent/.cloud-agents-apps.json';
const settingsLimit = 64 * 1024;
const bodyLimit = 2 * 1024 * 1024;

// Open the file as agent, not as the runner. Accept only a regular file owned by agent.
const readSettings = `
  import { constants, fstatSync, openSync, readSync } from 'node:fs';
  let fd;
  try {
    fd = openSync(process.argv[1], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    process.stdout.write('{}');
  }
  if (fd !== undefined) {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.size > ${settingsLimit}) throw new Error();
    const bytes = Buffer.alloc(${settingsLimit + 1});
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size);
      if (!count) break;
      size += count;
    }
    if (size > ${settingsLimit}) throw new Error();
    process.stdout.write(bytes.subarray(0, size));
  }
`;

async function appPorts(): Promise<Map<string, number>> {
  const { connection, env } = makeGuestTools();
  try {
    let output = '';
    const result = await env().exec([process.execPath, '--input-type=module', '-e', readSettings, '--', settingsPath], {
      cwd: '/', inheritEnv: false, timeout: 5,
      onOutput(text, _ctx, { stream }) {
        if (stream === 'stdout' && output.length <= settingsLimit) output += text.slice(0, settingsLimit + 1 - output.length);
      },
    }, BACKGROUND_CONTEXT);
    if (!result.ok || result.value.exitCode !== 0 || output.length > settingsLimit) throw new Error();
    const settings: unknown = JSON.parse(output);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error();
    const apps = new Map<string, number>();
    for (const [name, port] of Object.entries(settings)) {
      if (!slug.test(name) || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error();
      apps.set(name, port);
    }
    return apps;
  } finally {
    await connection.close();
  }
}

function validApiPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/api/') || /[^\x21-\x7e]|[\\#]/.test(path)) return false;
  // Reject path traversal and encoded separators before sending the original path.
  try {
    return path.split('?', 1)[0].split('/').every(segment => {
      const decoded = decodeURIComponent(segment);
      return decoded !== '.' && decoded !== '..' && !/[/%\\?#;\p{Cc}]/u.test(decoded);
    });
  } catch {
    return false;
  }
}

async function fetchApp(port: number, path: string, kind: 'html' | 'json'): Promise<WebAppResult> {
  const signal = AbortSignal.timeout(5000);
  try {
    const reply = await new Promise<IncomingMessage>((resolve, reject) => {
      // A one-use agent does not inherit the global agent's proxy settings.
      get({ hostname: '127.0.0.1', port, path, method: 'GET', agent: false, signal }, resolve)
        .once('error', reject)
        .once('close', () => reject(new Error()));
    });
    const { statusCode, headers } = reply;
    const mime = kind === 'html' ? 'text/html' : 'application/json';
    if (statusCode === undefined || statusCode < 200 || statusCode >= 300 ||
        headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== mime ||
        (headers['content-encoding'] !== undefined && headers['content-encoding'] !== 'identity')) {
      reply.destroy();
      return { error: 'The web app returned an unsupported response' };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of reply) {
      size += chunk.length;
      if (size > bodyLimit) return { error: 'The web app response exceeds 2 MiB' };
      chunks.push(chunk);
    }
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    if (kind === 'json') JSON.parse(body);
    return { body, kind };
  } catch {
    return { error: signal.aborted ? 'The web app request timed out' : 'Could not load the web app' };
  }
}

export async function webApp(request: WebAppRequest): Promise<WebAppResult> {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return { error: 'Invalid web app request' };
  const { name, path } = request;
  if (name !== undefined && (typeof name !== 'string' || !slug.test(name))) return { error: 'Invalid web app name' };
  if (path !== undefined && (name === undefined || !validApiPath(path))) return { error: 'Use a path under /api/' };

  let apps: Map<string, number>;
  try {
    apps = await appPorts();
  } catch {
    return { error: 'Could not read the web app list' };
  }
  if (name === undefined) return { apps: [...apps.keys()].sort() };
  const port = apps.get(name);
  if (port === undefined) return { error: 'Web app not found' };
  return fetchApp(port, path ?? '/', path === undefined ? 'html' : 'json');
}
