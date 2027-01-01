import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import type { Models } from '@earendil-works/pi-ai/models';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { openProcess } from '@earendil-works/pi-env';
import type { ImageModel, ImageRef, Picture, ImageMimeType } from '../../packages/protocol/media.ts';
import { brokerMessage, isBrokerProvider } from './broker-models.ts';
import type { makeGuestTools } from './tools.ts';

const maxBytes = 12 * 1024 * 1024;
const pictureDir = join(homedir(), '.local/state/cloud-agents/images');
const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;

function imageType(bytes: Buffer): ImageMimeType {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Image must be PNG, JPEG or WebP');
}

function decodeImage(data: string) {
  if (data.length > Math.ceil(maxBytes / 3) * 4) throw new Error('Image exceeds 12 MiB');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > maxBytes) throw new Error('Image exceeds 12 MiB');
  return bytes;
}

function storePicture(bytes: Buffer, name: string): ImageRef {
  const id = createHash('sha256').update(bytes).digest('hex');
  const path = join(pictureDir, id);
  if (!existsSync(path)) {
    mkdirSync(pictureDir, { recursive: true, mode: 0o700 });
    const temp = join(pictureDir, randomUUID());
    try {
      writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' });
      // Publish a complete copy without replacing a copy of the same image.
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      rmSync(temp, { force: true });
    }
  }
  return { id, name };
}

export function savePicture(picture: Picture, name: string): ImageRef {
  const bytes = decodeImage(picture.data);
  if (imageType(bytes) !== picture.mimeType) throw new Error('Image format does not match its MIME type');
  return storePicture(bytes, name);
}

export function readPicture(imageId: string): Picture | undefined {
  if (typeof imageId !== 'string' || imageId.length !== 64 || !/^[0-9a-f]{64}$/.test(imageId)) return undefined;
  try {
    const bytes = readFileSync(join(pictureDir, imageId));
    return { mimeType: imageType(bytes), data: bytes.toString('base64') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function workspacePath(root: string, path: string) {
  const relative = posix.relative(root, posix.resolve(root, path.replace(/^@/, '')));
  if (!relative || relative === '..' || relative.startsWith('../') || /[\u0000-\u001f\u007f]/.test(relative)) {
    throw new Error('Use a file path inside the workspace');
  }
  return relative;
}

// Run as the agent user. Open each directory without following links and keep its
// descriptor while opening the next entry, so another tool cannot redirect a path.
const guestFile = `
  import { constants, closeSync, createReadStream, createWriteStream, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
  import { pipeline } from 'node:stream/promises';
  const [root, action, path] = process.argv.slice(1);
  const parts = path.split('/');
  const name = parts.pop();
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let dir = openSync(root, flags);
  for (const part of parts) {
    const next = '/proc/self/fd/' + dir + '/' + part;
    if (action === 'check') {
      try { mkdirSync(next); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const fd = openSync(next, flags);
    closeSync(dir);
    dir = fd;
  }
  const file = '/proc/self/fd/' + dir + '/' + name;
  if (action === 'check') {
    if (['png', 'jpg', 'jpeg', 'webp'].some(ext => lstatSync(file + '.' + ext, { throwIfNoEntry: false }))) process.exitCode = 17;
  } else if (action === 'read') {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) throw new Error('Not a regular file');
    await pipeline(createReadStream('', { fd, start: 0, end: ${maxBytes} }), process.stdout);
  } else {
    await pipeline(process.stdin, createWriteStream(file, { flags: 'wx' }));
  }
`;

type GuestWorkspace = ReturnType<typeof makeGuestTools>;

async function guestImageFile(workspace: GuestWorkspace, action: 'check' | 'read' | 'write', path: string, signal: AbortSignal, bytes?: Buffer) {
  signal.throwIfAborted();
  const absolute = posix.isAbsolute(path);
  const output: Uint8Array[] = [];
  const child = await openProcess(workspace.env().connection, {
    argv: [process.execPath, '--input-type=module', '-e', guestFile, '--', absolute ? '/' : workspace.cwd, action, absolute ? path.slice(1) : path],
    cwd: '/',
    inheritEnv: false,
    onStdout: chunk => output.push(chunk),
  });
  const close = () => child.close();
  signal.addEventListener('abort', close, { once: true });
  try {
    if (signal.aborted) close();
    if (bytes) {
      const chunkSize = 64 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) child.write(bytes.subarray(offset, offset + chunkSize));
    }
    child.closeStdin();
    const code = await child.exited;
    signal.throwIfAborted();
    if (code === 17 && action === 'check') throw new Error(`Output already exists: ${path}. Choose a new path`);
    if (code !== 0) throw new Error(`Could not ${action} the ${absolute ? 'VM' : 'workspace'} path: ${path}`);
    return Buffer.concat(output);
  } finally {
    signal.removeEventListener('abort', close);
    child.close();
  }
}

export function makeImages(models: Models, choice: () => ImageModel | undefined, workspace: GuestWorkspace | undefined) {
  return defineExtension({
    name: 'cloud-images',
    tools: [defineTool({
      name: 'publish_image',
      description: 'Share one existing PNG, JPEG or WebP from the agent VM as a chat attachment (up to 12 MiB). Use this to show screenshots in chat instead of making a file link.',
      callers: ['model'],
      replay: 'unsafe',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Absolute VM path or path relative to the workspace' } },
        required: ['path'],
        additionalProperties: false,
      } as const,
      async execute(args, _api, ctx) {
        if (!workspace) throw new Error('Sharing images requires an agent VM workspace');
        const { path } = args as { path: string };
        if (/[\u0000-\u001f\u007f]/.test(path)) throw new Error('Image path must not contain control characters');
        const file = posix.isAbsolute(path) ? posix.resolve(path) : workspacePath(workspace.cwd, path);
        const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(ctx.abortSignal ? [ctx.abortSignal] : [])]);
        const bytes = await guestImageFile(workspace, 'read', file, signal);
        if (bytes.length > maxBytes) throw new Error('Image exceeds 12 MiB');
        imageType(bytes);
        const ref = storePicture(bytes, posix.basename(file));
        return { output: [{ type: 'text', text: `Shared image:\n${file}` }], details: { images: [ref] } };
      },
    }), defineTool({
      name: 'imagegen',
      description: 'Generate images or edit reference images with the separately configured image model. Include all visual instructions in the prompt. Save the original PNG, JPEG or WebP to the workspace. The output extension matches the image format. Existing files are not overwritten.',
      callers: ['model'],
      replay: 'unsafe',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', minLength: 1, description: 'Complete visual instructions, including what to preserve when editing' },
          path: { type: 'string', minLength: 1, description: 'Output path inside the workspace' },
          references: { type: 'array', items: { type: 'string', minLength: 1 }, description: 'Optional reference image paths inside the workspace' },
        },
        required: ['prompt', 'path'],
        additionalProperties: false,
      } as const,
      async execute(args, api, ctx) {
        if (!workspace) throw new Error('Image generation requires an agent VM workspace');
        const selected = choice();
        if (!selected) throw new Error('Select an image model in agent settings first');
        const { provider, modelId } = selected;
        const signal = AbortSignal.any([AbortSignal.timeout(300_000), ...(ctx.abortSignal ? [ctx.abortSignal] : [])]);
        const model = (await models.getAvailableOfType('image', provider, { signal })).find(candidate => candidate.id === modelId);
        if (!model || !models.getProvider(provider)?.generateImages) throw new Error(`Image model unavailable: ${provider}/${modelId}`);
        const { prompt, path, references = [] } = args as { prompt: string; path: string; references?: string[] };
        if (references.length && !model.input.includes('image')) throw new Error('The selected image model does not accept reference images');
        const target = workspacePath(workspace.cwd, path);
        const stem = target.slice(0, target.length - posix.extname(target).length);
        await guestImageFile(workspace, 'check', stem, signal);
        const input = await Promise.all(references.map(async path => {
          const bytes = await guestImageFile(workspace, 'read', workspacePath(workspace.cwd, path), signal);
          if (bytes.length > maxBytes) throw new Error('Reference image exceeds 12 MiB');
          return { type: 'image' as const, mimeType: imageType(bytes), data: bytes.toString('base64') };
        }));
        api.output(`Generating with ${provider}/${modelId}`);
        const result = await models.generateImages(model, { input: [{ type: 'text', text: prompt }, ...input] }, { signal, maxRetries: 0 });
        const blocks = result.output.filter(block => block.type === 'image');
        const { usage } = result;
        signal.throwIfAborted();
        if (result.stopReason !== 'stop' || !blocks.length) {
          const brokerError = isBrokerProvider(provider) && brokerMessage(result.errorMessage);
          return {
            output: [{ type: 'text', text: brokerError || (result.stopReason === 'error' ? 'Image provider returned an error'
              : result.stopReason === 'aborted' ? 'Image generation cancelled' : 'Image provider returned no images') }],
            isError: true,
            usage,
          };
        }
        const files = blocks.map((block, index) => {
          const bytes = decodeImage(block.data);
          const extension = extensions[imageType(bytes)];
          return { bytes, path: `${stem}${index ? `-${index + 1}` : ''}.${extension}` };
        });
        const images: ImageRef[] = [];
        for (const { bytes, path } of files) {
          await guestImageFile(workspace, 'write', path, signal, bytes);
          images.push(storePicture(bytes, posix.basename(path)));
        }
        return { output: [{ type: 'text', text: `Saved images:\n${files.map(file => file.path).join('\n')}` }], details: { images }, usage };
      },
    })],
  });
}
