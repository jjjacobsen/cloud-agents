import { spawn } from 'node:child_process';
import { lstat, readFile, unlink } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

import { blockSize, checkedTar, checksum, metadataLimit, metadataName, optional, required } from '../packages/protocol/archive.ts';

const transferTimeout = 24 * 60 * 60_000;
const tarOptions = ['--no-acls', '--no-xattrs', '--no-fflags', '--no-mac-metadata'];

function transferUrl(requestId: string) {
  return `http://127.0.0.1:4311/transfer/${requestId}`;
}

async function get(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, redirect: 'error' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Transfer not available');
  }
  return response.body;
}

function checkMetadata(bytes: Buffer, id: string, host: string) {
  const metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (metadata?.version !== 1 || metadata.id !== id || metadata.host !== host) throw new Error('Backup belongs to another VM or host');
}

export async function backupMetadata(requestId: string, id: string, host: string) {
  const body = await get(`${transferUrl(requestId)}/metadata`, AbortSignal.timeout(30_000));
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > metadataLimit) throw new Error('Agent metadata is too large');
    chunks.push(chunk);
  }
  const metadata = Buffer.concat(chunks, size);
  checkMetadata(metadata, id, host);
  return metadata;
}

function tar(args: string[], direction: 'read' | 'write', signal: AbortSignal) {
  const child = spawn('/usr/bin/tar', args, {
    env: { ...process.env, COPYFILE_DISABLE: '1' }, signal,
    stdio: [direction === 'write' ? 'pipe' : 'ignore', direction === 'read' ? 'pipe' : 'ignore', 'ignore'],
  });
  const done = new Promise<void>((resolve, reject) => {
    let error: Error | undefined;
    child.once('error', cause => { error = cause; });
    child.once('close', code => {
      if (code === 0 && !error) resolve();
      else reject(error ?? new Error('tar failed'));
    });
  });
  return { child, done };
}

// Only the first header needs POSIX ustar. Use GNU tar for the VM disk, which
// can exceed ustar's 8 GiB size limit, without adding extended tar entries.
async function* prependMetadata(metadata: Buffer, entries: AsyncIterable<Buffer>) {
  const header = Buffer.alloc(blockSize);
  header.write(metadataName);
  header.write('0000600\0' + '0000000\0'.repeat(2), 100);
  header.write(metadata.length.toString(8).padStart(11, '0') + '\0' + '00000000000\0', 124);
  header.write('0', 156);
  header.write('ustar\0' + '00', 257);
  header.write(checksum(header).toString(8).padStart(6, '0') + '\0 ', 148);
  yield header;
  yield metadata;
  yield Buffer.alloc((blockSize - metadata.length % blockSize) % blockSize);
  yield* entries;
}

export async function uploadArchive(requestId: string, instance: string, metadata: Buffer) {
  if (!(await lstat(instance)).isDirectory()) throw new Error('Invalid Lima directory');
  const files = [];
  for (const name of [...required, ...optional]) {
    try {
      if (!(await lstat(join(instance, name))).isFile()) throw new Error('Invalid Lima file');
      files.push(name);
    } catch (error) {
      if (!optional.includes(name) || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(transferTimeout)]);
  const { child, done } = tar(['-cf', '-', '--format=gnutar', ...tarOptions, '-C', instance, ...files], 'read', signal);
  const upload = request(transferUrl(requestId), { method: 'PUT', signal, headers: { 'Content-Type': 'application/gzip' } });
  const response = new Promise<void>((resolve, reject) => {
    upload.on('error', reject);
    upload.once('response', reply => {
      reply.on('error', reject);
      reply.resume();
      if (reply.statusCode! >= 200 && reply.statusCode! < 300) reply.once('end', resolve);
      else reject(new Error('Backup upload rejected'));
    });
  });
  const sent = pipeline(prependMetadata(metadata, child.stdout!), checkedTar, createGzip({ level: 1, chunkSize: 256 * 1024 }), upload, { signal });
  try {
    await Promise.all([sent, done, response]);
  } finally {
    abort.abort();
    await Promise.allSettled([sent, done]);
  }
}

export async function extractArchive(requestId: string, destination: string, id: string, host: string) {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(transferTimeout)]);
  const response = await get(transferUrl(requestId), signal);
  const { child, done } = tar(['-xSf', '-', '--no-same-owner', '--no-same-permissions', ...tarOptions, '-C', destination], 'write', signal);
  const extracted = pipeline(response, createGunzip({ chunkSize: 256 * 1024 }), checkedTar, child.stdin!, { signal });
  try {
    await Promise.all([extracted, done]);
  } finally {
    abort.abort();
    await Promise.allSettled([extracted, done]);
  }
  const metadata = join(destination, metadataName);
  checkMetadata(await readFile(metadata), id, host);
  await unlink(metadata);
}
