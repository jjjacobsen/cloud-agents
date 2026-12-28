import { randomUUID } from 'node:crypto';
import { constants, linkSync, lstatSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs';
import { mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { checkedTar } from '../../packages/protocol/archive.ts';

export type BackupMetadata = {
  version: 1; vmVersion?: string; id: string; host: string; created: string; name: string; instructions: string;
  choices: string; cpus: number; memory: number; disk: number;
};

export const backupDirectory = resolve(homedir(), '.local', 'share', 'cloud-agents-client', 'backups');
const basename = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,247}\.tar\.gz$/;
const slug = /^(?=[a-z0-9-]{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuid = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}';
const requestIdPattern = new RegExp(`^${uuid}$`);
const route = new RegExp(`^/transfer/(${uuid})(/metadata)?$`);
const maxMetadata = 1024 * 1024;
const tarName = Buffer.alloc(100);
tarName.write('agent.json');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class InvalidArchive extends Error {
  constructor() { super('Invalid backup archive'); }
}

type Operation = ({ upload: Buffer; replace: boolean; staged?: string } | { upload?: undefined; version: string }) & {
  file: string; active?: AbortController; success?: boolean;
};
const operations = new Map<string, Operation>();

function parseMetadata(bytes: Buffer): BackupMetadata {
  if (!bytes.length || bytes.length > maxMetadata) throw new InvalidArchive();
  let data, choices;
  try {
    data = JSON.parse(utf8.decode(bytes));
    if (typeof data?.choices === 'string') choices = JSON.parse(data.choices);
  } catch { throw new InvalidArchive(); }
  if (!data || Object.keys(data).length !== (data.vmVersion === undefined ? 10 : 11) ||
    (data.vmVersion !== undefined && (typeof data.vmVersion !== 'string' || !/^v\d+\.\d+\.\d+$/.test(data.vmVersion))) || data.version !== 1 ||
    typeof data.id !== 'string' || !slug.test(data.id) || typeof data.host !== 'string' || !slug.test(data.host) ||
    typeof data.name !== 'string' || data.name.length > 64 || !/[\p{L}\p{N}]/u.test(data.name) ||
    typeof data.instructions !== 'string' || typeof data.created !== 'string' || !Number.isFinite(Date.parse(data.created)) ||
    new Date(data.created).toISOString() !== data.created || !Number.isInteger(data.cpus) || data.cpus < 1 || data.cpus > 64 ||
    typeof data.memory !== 'number' || !(data.memory >= 1 && data.memory <= 512) ||
    typeof data.disk !== 'number' || !(data.disk >= 8 && data.disk <= 4096) ||
    !choices || typeof choices !== 'object' || Array.isArray(choices)) throw new InvalidArchive();
  for (const [key, choice] of Object.entries(choices)) {
    if (!choice || typeof choice !== 'object' || !('modelId' in choice) || typeof choice.modelId !== 'string') throw new InvalidArchive();
    if (key === 'image') {
      if (!choice.modelId || !('provider' in choice) || typeof choice.provider !== 'string' || !choice.provider ||
        Object.keys(choice).length !== 2) throw new InvalidArchive();
    } else if (key !== 'orchestrator' && key !== 'worker' || !('thinking' in choice) || typeof choice.thinking !== 'string' ||
      ('provider' in choice && typeof choice.provider !== 'string') ||
      Object.keys(choice).some(key => key !== 'provider' && key !== 'modelId' && key !== 'thinking')) throw new InvalidArchive();
  }
  return data;
}

function entrySize(header: Buffer) {
  const octal = (start: number, end: number) => {
    const digits = /^ *([0-7]+)[\0 ]*$/.exec(header.toString('latin1', start, end));
    return digits ? parseInt(digits[1], 8) : NaN;
  };
  let checksum = 8 * 32;
  for (let i = 0; i < header.length; i++) if (i < 148 || i >= 156) checksum += header[i];
  const size = octal(124, 136);
  if (!header.subarray(0, 100).equals(tarName) || header.toString('latin1', 257, 265) !== 'ustar\0' + '00' ||
    (header[156] !== 48 && header[156] !== 0) || header[345] !== 0 || octal(148, 156) !== checksum ||
    !(size > 0 && size <= maxMetadata)) throw new InvalidArchive();
  return size;
}

async function* fileChunks(file: FileHandle) {
  let offset = 0;
  while (true) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function inspect(file: FileHandle, expected?: Buffer, signal?: AbortSignal) {
  const gzip = createGunzip({ chunkSize: expected ? 1024 * 1024 : 16 * 1024 });
  const pumping = pipeline(Readable.from(fileChunks(file), { objectMode: false }), gzip, { signal });
  void pumping.catch(() => {});
  const header = Buffer.alloc(512);
  let headerBytes = 0, payloadBytes = 0;
  let payload: Buffer | undefined, metadata: BackupMetadata | undefined;
  try {
    // Check the full archive with the restore parser before publishing it.
    for await (let chunk of expected ? checkedTar(gzip) : gzip) {
      if (metadata) continue;
      if (!payload) {
        const copied = chunk.copy(header, headerBytes);
        headerBytes += copied;
        if (headerBytes < header.length) continue;
        payload = Buffer.alloc(entrySize(header));
        chunk = chunk.subarray(copied);
      }
      payloadBytes += chunk.copy(payload, payloadBytes);
      if (payloadBytes < payload.length) continue;
      metadata = parseMetadata(payload);
      if (!expected) break;
      if (!payload.equals(expected)) throw new InvalidArchive();
    }
    if (!metadata) throw new InvalidArchive();
    if (expected) await pumping;
    return metadata;
  } catch (error) {
    if (['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT'].includes((error as NodeJS.ErrnoException).code!)) throw new InvalidArchive();
    throw error;
  } finally {
    gzip.destroy();
    await pumping.catch(() => {});
  }
}

async function ensureDirectory() {
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  // A symlink may point at an operator-managed volume. Never change its permissions.
  if ((await stat(backupDirectory)).mode & 0o077) throw new Error('The backup directory must be private');
}

async function openBackup(file: string) {
  if (!basename.test(file)) throw new InvalidArchive();
  return open(join(backupDirectory, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

function backupVersion(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`;
}

function checkVersion(file: string, version: string) {
  const stat = lstatSync(join(backupDirectory, file), { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || backupVersion(stat) !== version) throw new Error('The backup changed');
}

function missing(error: unknown) {
  return ['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code!);
}

export async function listBackups() {
  await ensureDirectory();
  const backups = [];
  for (const entry of await readdir(backupDirectory, { withFileTypes: true })) {
    const file = entry.name;
    if (!entry.isFile() || !basename.test(file)) continue;
    try {
      backups.push({ file, ...await readBackup(file) });
    } catch (error) {
      if (!(error instanceof InvalidArchive) && !missing(error)) throw error;
    }
  }
  return backups.sort((a, b) => b.metadata.created.localeCompare(a.metadata.created));
}

export async function readBackup(file: string) {
  await using handle = await openBackup(file);
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile()) throw new InvalidArchive();
  const metadata = await inspect(handle);
  return { metadata, bytes: Number(stat.size), version: backupVersion(stat) };
}

export async function deleteBackup(body: Record<string, unknown>): Promise<void> {
  const { file, version, confirmation } = body;
  if (typeof file !== 'string' || typeof version !== 'string' || confirmation !== true) throw new Error('Confirm backup deletion');
  if ((await readBackup(file)).version !== version) throw new Error('The backup changed');
  if ([...operations.values()].some(operation => operation.file === file)) throw new Error('Backup transfer in progress');
  // Do not yield between checking the pathname and removing the archive.
  checkVersion(file, version);
  unlinkSync(join(backupDirectory, file));
}

function prepare(requestId: string, operation: Operation) {
  if (!requestIdPattern.test(requestId) || operations.has(requestId)) throw new Error('Invalid transfer request');
  operations.set(requestId, operation);
}

export function prepareBackup(requestId: string, metadata: BackupMetadata, rolling?: string): void {
  const upload = Buffer.from(JSON.stringify(metadata));
  const { id } = parseMetadata(upload);
  if (rolling !== undefined && !requestIdPattern.test(rolling)) throw new Error('Invalid backup schedule ID');
  // A schedule owns a separate filename. Manual and keep-all backups always use the transfer ID.
  prepare(requestId, { upload, file: rolling ? `${id}-rolling-${rolling}.tar.gz` : `${id}-${requestId}.tar.gz`, replace: rolling !== undefined });
}

export function prepareRestore(requestId: string, file: string, version: string): void {
  if (!basename.test(file)) throw new InvalidArchive();
  checkVersion(file, version);
  prepare(requestId, { file, version });
}

export function finishTransfer(requestId: string, hostSucceeded: boolean): boolean {
  const operation = operations.get(requestId);
  operations.delete(requestId);
  if (!operation?.success) operation?.active?.abort();
  if (!operation?.upload || !operation.staged) return operation?.success === true;
  const { staged, file } = operation;
  // Keep the previous rolling archive until the host has restored the VM to its original state.
  if (hostSucceeded && !operation.active!.signal.aborted) {
    try { renameSync(staged, join(backupDirectory, file)); }
    catch (error) { unlinkSync(staged); throw error; }
    return true;
  }
  unlinkSync(staged);
  return false;
}

async function receive(req: IncomingMessage, operation: Operation & { upload: Buffer }, signal: AbortSignal) {
  await ensureDirectory();
  signal.throwIfAborted();
  const temporary = join(backupDirectory, `.${randomUUID()}.part`);
  const handle = await open(temporary, 'wx+', 0o600);
  const writer = handle.createWriteStream({ autoClose: false });
  try {
    try {
      await handle.chmod(0o600);
      await pipeline(req, writer, { signal });
      await inspect(handle, operation.upload, signal);
    } finally {
      writer.destroy();
      await handle.close();
    }
    signal.throwIfAborted();
    if (operation.replace) operation.staged = temporary;
    else linkSync(temporary, join(backupDirectory, operation.file));
    operation.success = true;
  } finally {
    if (!operation.staged) await unlink(temporary);
  }
}

export async function transfer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const match = route.exec(req.url ?? '');
  const operation = match && operations.get(match[1]);
  if (!match || !operation || (match[2] && !operation.upload)) { res.writeHead(404).end(); return; }
  const method = match[2] || !operation.upload ? 'GET' : 'PUT';
  if (req.method !== method) { res.writeHead(405, { Allow: method }).end(); return; }
  if (match[2]) {
    const upload = operation.upload!;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': upload.length, 'Cache-Control': 'no-store' }).end(upload);
    return;
  }
  if (operation.active) { res.writeHead(409).end(); return; }
  const active = operation.active = new AbortController();
  const { signal } = active;
  res.once('close', () => { if (!res.writableFinished) active.abort(); });
  try {
    if (operation.upload) {
      await receive(req, operation, signal);
      res.writeHead(201).end();
    } else {
      await using handle = await openBackup(operation.file);
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || backupVersion(stat) !== operation.version) throw new InvalidArchive();
      await inspect(handle, undefined, signal);
      signal.throwIfAborted();
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': Number(stat.size), 'Cache-Control': 'no-store' });
      await pipeline(Readable.from(fileChunks(handle), { objectMode: false }), res, { signal });
      operation.success = true;
    }
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent || signal.aborted) res.destroy();
    else res.writeHead(error instanceof InvalidArchive ? 422 : !operation.upload && missing(error) ? 404 : 500).end();
  }
}
