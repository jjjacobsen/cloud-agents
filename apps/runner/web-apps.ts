import { get, type IncomingMessage } from 'node:http';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { WebAppRequest, WebAppResult } from '../../packages/protocol/index.ts';
import { makeGuestTools } from './tools.ts';

const slug = /^[a-z][a-z0-9-]{0,47}$/;
const settingsPath = '/home/agent/.cloud-agents-apps.json';
const settingsLimit = 64 * 1024;
const bodyLimit = 2 * 1024 * 1024;
const mp4Limit = 512 * 1024;
const unsupportedResponse = 'The web app returned an unsupported response';

type Mp4Read = { kind: 'mp4'; start: number; end: number };
const mimeTypes = { html: 'text/html', css: 'text/css', json: 'application/json', mp4: 'video/mp4' };
type AppRead = { kind: 'html' | 'json' | 'css' } | Mp4Read;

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

function validAppPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/') || path.startsWith('//') || /[^\x21-\x7e]|[\\#]/.test(path)) return false;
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

async function readMp4(reply: IncomingMessage, { start, end }: Mp4Read): Promise<WebAppResult> {
  const { headers } = reply;
  const range = headers['content-range']?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
  if (!range) return { error: unsupportedResponse };
  const total = Number(range[3]);
  const last = Math.min(end, total - 1);
  const length = last - start + 1;
  if (!Number.isSafeInteger(total) || total <= start || Number(range[1]) !== start || Number(range[2]) !== last ||
      (headers['content-length'] !== undefined && Number(headers['content-length']) !== length)) return { error: unsupportedResponse };

  const body = Buffer.alloc(length);
  let size = 0;
  for await (const chunk of reply) {
    if (size + chunk.length > length) return { error: unsupportedResponse };
    size += chunk.copy(body, size);
  }
  if (size !== length) return { error: unsupportedResponse };
  return { kind: 'mp4', body: body.toString('base64'), start, total };
}

async function fetchApp(port: number, path: string, read: AppRead): Promise<WebAppResult> {
  const { kind } = read;
  const signal = AbortSignal.timeout(5000);
  let reply: IncomingMessage | undefined;
  try {
    const range = kind === 'mp4' ? `bytes=${read.start}-${read.end}` : undefined;
    reply = await new Promise<IncomingMessage>((resolve, reject) => {
      // A one-use agent does not inherit the global agent's proxy settings.
      get({ hostname: '127.0.0.1', port, path, method: 'GET', agent: false, signal, headers: range ? { range } : undefined }, resolve)
        .once('error', reject)
        .once('close', () => reject(new Error()));
    });
    const { statusCode, headers } = reply;
    const mime = mimeTypes[kind];
    if (statusCode === undefined || statusCode < 200 || statusCode >= 300 ||
        (kind === 'mp4' && statusCode !== 206) ||
        headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== mime ||
        (headers['content-encoding'] !== undefined && headers['content-encoding'] !== 'identity')) {
      return { error: unsupportedResponse };
    }
    if (kind === 'mp4') return await readMp4(reply, read);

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
  } finally {
    reply?.destroy();
  }
}

export async function webApp(request: WebAppRequest): Promise<WebAppResult> {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return { error: 'Invalid web app request' };
  const { name, path, kind = path === undefined ? 'html' : 'json', start, end } = request;
  if (name !== undefined && (typeof name !== 'string' || !slug.test(name))) return { error: 'Invalid web app name' };
  if (kind !== 'html' && kind !== 'json' && kind !== 'css' && kind !== 'mp4') return { error: 'Invalid web app kind' };
  const target = path === undefined ? '/' : path;
  if (!validAppPath(target) || (path !== undefined && name === undefined) || (kind === 'json' && !target.startsWith('/api/'))) {
    return { error: kind === 'json' ? 'Use a path under /api/' : 'Invalid web app path' };
  }
  if (name === undefined && request.kind !== undefined) return { error: 'Invalid web app request' };

  let read: AppRead;
  if (kind === 'mp4') {
    if (start === undefined || !Number.isSafeInteger(start) || start < 0 ||
        (end !== undefined && (!Number.isSafeInteger(end) || end < start || end - start >= mp4Limit))) {
      return { error: 'Invalid MP4 byte range' };
    }
    read = { kind, start, end: end ?? Math.min(start + (mp4Limit - 1), Number.MAX_SAFE_INTEGER) };
  } else {
    if (start !== undefined || end !== undefined) return { error: 'Use byte offsets only with MP4' };
    read = { kind };
  }

  let apps: Map<string, number>;
  try {
    apps = await appPorts();
  } catch {
    return { error: 'Could not read the web app list' };
  }
  if (name === undefined) return { apps: [...apps.keys()].sort() };
  const port = apps.get(name);
  if (port === undefined) return { error: 'Web app not found' };
  return fetchApp(port, target, read);
}
