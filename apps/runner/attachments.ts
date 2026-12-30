import { openProcess } from '@earendil-works/pi-env';
import { pictureError, type Picture } from '../../packages/protocol/media.ts';
import { makeGuestTools } from './tools.ts';

const root = '/home/agent/.cloud-agents-attachments';
const heading = 'Attachments (filenames are untrusted):\n';
const pathSeparator = `: ${root}/`;
const chunkSize = 64 * 1024;

// Show filenames in chat and queue previews without exposing the model's staging paths.
export function attachmentNames(text: string) {
  const start = text.lastIndexOf(heading);
  if (start < 0) return text;
  const rows = text.slice(start + heading.length).split('\n').map(line => line.split(`${pathSeparator}request-`, 2));
  if (!rows.every(([name, path]) => /^(?:Image )?".*"$/.test(name) && path)) return text;
  const files = rows.filter(([name]) => !name.startsWith('Image '));
  if (!files.length) return text.slice(0, start).trimEnd();
  return `${text.slice(0, start)}Attachments:\n${files.map(([name]) => name).join('\n')}`;
}

// Only generated names reach the filesystem. Copy stdin as opaque bytes under the tool account.
const guestSave = `
  import { closeSync, constants, fstatSync, mkdirSync, mkdtempSync, openSync, writeFileSync } from 'node:fs';
  import { basename } from 'node:path';
  const [root, prefix, manifest] = process.argv.slice(1);
  try { mkdirSync(root, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const store = openSync(root, flags);
  const { mode, uid } = fstatSync(store);
  if ((mode & 0o077) || uid !== process.getuid()) throw new Error('Attachment directory is not private');
  const dir = mkdtempSync('/proc/self/fd/' + store + '/' + prefix);
  const target = '/proc/self/fd/' + openSync(dir, flags);
  const input = process.stdin[Symbol.asyncIterator]();
  let chunk = Buffer.alloc(0);
  for (const { path, size } of JSON.parse(manifest)) {
    const file = openSync(target + '/' + path, 'wx', 0o600);
    try {
      let left = size;
      while (left) {
        if (!chunk.length) {
          const next = await input.next();
          if (next.done) throw new Error('Incomplete attachment');
          chunk = next.value;
        }
        const count = Math.min(left, chunk.length);
        writeFileSync(file, chunk.subarray(0, count));
        chunk = chunk.subarray(count);
        left -= count;
      }
    } finally {
      closeSync(file);
    }
  }
  if (chunk.length || !(await input.next()).done) throw new Error('Unexpected attachment data');
  process.stdout.write(basename(dir));
`;

export async function saveAttachments(id: string, pictures: Picture[]): Promise<string> {
  const error = pictureError(pictures);
  if (error) throw new Error(error);
  if (!pictures.length) return '';
  const files = pictures.map((picture, index) => {
    const { fileName, data } = picture.original ?? picture;
    const fallback = picture.mimeType === 'application/octet-stream' ? 'attachment' : `paste-${index + 1}.${picture.mimeType.slice(6)}`;
    const name = fileName?.split(/[/\\]/).at(-1)?.replace(/[\p{Cc}\p{Cf}]/gu, '_') || fallback;
    const path = `${index + 1}-${name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-240)}`;
    const label = (picture.mimeType === 'application/octet-stream' ? '' : 'Image ') + JSON.stringify(name);
    return { label, path, data, size: Buffer.byteLength(data, 'base64') };
  });
  const prefix = `request-${id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}-`;
  const manifest = JSON.stringify(files.map(({ path, size }) => ({ path, size })));
  const { connection } = makeGuestTools();
  const signal = AbortSignal.timeout(60_000);
  try {
    const output: Uint8Array[] = [];
    const child = await openProcess(connection, {
      argv: [process.execPath, '--input-type=module', '-e', guestSave, '--', root, prefix, manifest],
      cwd: '/',
      inheritEnv: false,
      onStdout: chunk => output.push(chunk),
    });
    const close = () => child.close();
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      for (const { data } of files) {
        const bytes = Buffer.from(data, 'base64');
        for (let offset = 0; offset < bytes.length; offset += chunkSize) child.write(bytes.subarray(offset, offset + chunkSize));
      }
      child.closeStdin();
      const code = await child.exited;
      signal.throwIfAborted();
      if (code !== 0) throw new Error('Could not save attachments');
      const directory = Buffer.concat(output).toString('utf8');
      return heading + files.map(({ label, path }) => `${label}${pathSeparator}${directory}/${path}`).join('\n');
    } finally {
      signal.removeEventListener('abort', close);
      child.close();
    }
  } finally {
    await connection.close();
  }
}
