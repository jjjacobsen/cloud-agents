import { constants, lstatSync, unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { checkedTar, metadataLimit } from '../../packages/protocol/archive.ts';
import { validKvmId, validVmArch, type VmArch } from '../../packages/protocol/provisioning.ts';
import { sharedChoicesJson } from './settings.ts';
import {
  backupDirectory, backupStorageStatus, backupVersion, encryptedFilename, encryptedLabel, installationFilename,
  missingBackup, openDestination, publishBackup, storageError, validFilename, vmFilename,
} from './backup-storage.ts';

export type BackupMetadata = {
  version: 1; vmVersion?: string; id: string; host: string; created: string; name: string; instructions: string;
  choices: string; cpus: number; memory: number; disk: number;
} & ({ kind?: undefined; arch?: undefined } | { kind: 'kvm'; arch: VmArch });

const slug = /^(?=[a-z0-9-]{1,32}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuid = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}';
const requestIdPattern = new RegExp(`^${uuid}$`);
const route = new RegExp(`^/transfer/(${uuid})(/metadata)?$`);
const tarName = Buffer.alloc(100);
tarName.write('agent.json');
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class InvalidArchive extends Error {
  constructor() { super('Invalid backup archive'); }
}

type Upload = { upload: Buffer; replace: boolean; installationPath?: string; scratch?: string };
type Download = { upload?: undefined; version: string; directory: string };
type Operation = (Upload | Download) & {
  file: string; active?: AbortController; transferring?: Promise<void>; success?: boolean; finishing?: boolean;
};
const operations = new Map<string, Operation>();

export function backupUploadActive() {
  return [...operations.values()].some(operation => operation.upload);
}

function parseMetadata(bytes: Buffer): BackupMetadata {
  if (!bytes.length || bytes.length > metadataLimit) throw new InvalidArchive();
  let data, choices;
  try {
    data = JSON.parse(utf8.decode(bytes));
    if (typeof data?.choices === 'string') choices = JSON.parse(data.choices);
  } catch { throw new InvalidArchive(); }
  const kvm = data?.kind === 'kvm';
  if (!data || Object.keys(data).length !== 10 + Number(data.vmVersion !== undefined) + (kvm ? 2 : 0) ||
    (kvm ? !validKvmId(data.id) || !validVmArch(data.arch) || !Number.isInteger(data.memory) || !Number.isInteger(data.disk)
      : data.kind !== undefined || data.arch !== undefined) ||
    (data.vmVersion !== undefined && (typeof data.vmVersion !== 'string' || !/^v\d+\.\d+\.\d+$/.test(data.vmVersion))) || data.version !== 1 ||
    typeof data.id !== 'string' || !slug.test(data.id) || typeof data.host !== 'string' || !slug.test(data.host) ||
    typeof data.name !== 'string' || data.name.length > 131 || !/[\p{L}\p{N}]/u.test(data.name) ||
    typeof data.instructions !== 'string' || typeof data.created !== 'string' || !Number.isFinite(Date.parse(data.created)) ||
    new Date(data.created).toISOString() !== data.created || !Number.isInteger(data.cpus) || data.cpus < 1 || data.cpus > 64 ||
    typeof data.memory !== 'number' || !(data.memory >= 1 && data.memory <= 512) ||
    typeof data.disk !== 'number' || !(data.disk >= 8 && data.disk <= 4096) ||
    !choices || typeof choices !== 'object' || Array.isArray(choices)) throw new InvalidArchive();
  for (const [key, choice] of Object.entries(choices)) {
    if (!choice || typeof choice !== 'object' || !('modelId' in choice) || typeof choice.modelId !== 'string') throw new InvalidArchive();
    if (key === 'image' || key === 'classifier') {
      if (!choice.modelId || !('provider' in choice) || typeof choice.provider !== 'string' || !choice.provider ||
        Object.keys(choice).length !== 2) throw new InvalidArchive();
    } else if (key !== 'orchestrator' && key !== 'worker' || !('thinking' in choice) || typeof choice.thinking !== 'string' ||
      ('provider' in choice && typeof choice.provider !== 'string') ||
      Object.keys(choice).some(key => key !== 'provider' && key !== 'modelId' && key !== 'thinking')) throw new InvalidArchive();
  }
  return { ...data, choices: sharedChoicesJson(data.choices) };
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
    !(size > 0 && size <= metadataLimit)) throw new InvalidArchive();
  return size;
}

async function* fileChunks(file: FileHandle, chunkSize = 64 * 1024) {
  let offset = 0;
  while (true) {
    const buffer = Buffer.allocUnsafe(chunkSize);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    if (!bytesRead) return;
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function inspect(file: FileHandle, expected?: Buffer, signal?: AbortSignal) {
  const gzip = createGunzip({ chunkSize: expected ? 1024 * 1024 : 16 * 1024 });
  const pumping = pipeline(Readable.from(fileChunks(file, expected ? 256 * 1024 : undefined), { objectMode: false }), gzip, { signal });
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

function openBackup(path: string) {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

function checkVersion(directory: string, path: string, version: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || backupVersion(directory, stat) !== version) throw new Error('The backup changed');
}

async function archive(directory: string, folder: string, file: string) {
  await using handle = await openBackup(join(folder, file));
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile()) throw new InvalidArchive();
  const base = { directory, file, bytes: Number(stat.size), version: backupVersion(directory, stat) };
  if (vmFilename.test(file)) {
    const metadata = await inspect(handle);
    return { ...base, metadata, kind: 'vm' as const, encrypted: false, created: metadata.created };
  }
  const encrypted = encryptedFilename.test(file);
  const label = encrypted ? encryptedLabel(file) : { kind: 'installation' as const };
  return { ...base, metadata: undefined, ...label, encrypted, created: new Date(Number(stat.mtimeMs)).toISOString() };
}

export async function listBackups() {
  const storage = backupStorageStatus();
  const backups = [];
  for (const location of storage.locations) {
    const { directory, isDefault } = location;
    try {
      using folder = openDestination(directory);
      for (const entry of await readdir(folder.path, { withFileTypes: true })) {
        if (!entry.isFile() || !validFilename(entry.name)) continue;
        try { backups.push(await archive(directory, folder.path, entry.name)); }
        catch (error) { if (!(error instanceof InvalidArchive) && !missingBackup(error)) throw error; }
      }
    } catch (error) {
      if (!isDefault || !missingBackup(error)) location.error = storageError(error);
    }
  }
  return { storage, backups: backups.sort((a, b) => b.created.localeCompare(a.created)) };
}

export async function readBackup(directory: string, file: string) {
  if (encryptedFilename.test(file)) throw new Error('Decrypt the archive offline first');
  if (installationFilename.test(file)) throw new Error('Use the installation recovery procedure');
  if (!vmFilename.test(file)) throw new InvalidArchive();
  using folder = openDestination(directory);
  const backup = await archive(directory, folder.path, file);
  if (!backup.metadata) throw new InvalidArchive();
  return { metadata: backup.metadata, version: backup.version };
}

export function deleteBackup(body: Record<string, unknown>): void {
  const { directory, file, version, confirmation } = body;
  if (typeof directory !== 'string' || typeof file !== 'string' || !validFilename(file) ||
      typeof version !== 'string' || confirmation !== true) throw new Error('Confirm backup deletion');
  if ([...operations.values()].some(operation => !operation.upload && operation.directory === directory && operation.file === file)) {
    throw new Error('Backup transfer in progress');
  }
  using folder = openDestination(directory);
  const path = join(folder.path, file);
  // Do not yield between checking the pathname and removing the archive.
  checkVersion(directory, path, version);
  unlinkSync(path);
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

export function prepareInstallationVmBackup(requestId: string, metadata: BackupMetadata, path: string): void {
  const upload = Buffer.from(JSON.stringify(metadata));
  parseMetadata(upload);
  prepare(requestId, { upload, file: `${requestId}.tar.gz`, replace: false, installationPath: path });
}

export function prepareRestore(requestId: string, directory: string, file: string, version: string): void {
  if (!vmFilename.test(file)) throw new InvalidArchive();
  using folder = openDestination(directory);
  checkVersion(directory, join(folder.path, file), version);
  prepare(requestId, { directory, file, version });
}

export async function finishTransfer(requestId: string, hostSucceeded: boolean): Promise<boolean> {
  const operation = operations.get(requestId);
  if (!operation) return false;
  operation.finishing = true;
  if (!hostSucceeded) operation.active?.abort();
  // On disconnect, wait for the transfer to release its files before removing staging.
  await operation.transferring?.catch(() => {});
  try {
    if (!hostSucceeded || !operation.success || operation.active?.signal.aborted) return false;
    // Leave the VM's old backup in place and let the host restart it before copying to destinations.
    if (operation.upload && operation.scratch) {
      await publishBackup(join(operation.scratch, 'archive'), operation.file, operation.replace, parseMetadata(operation.upload).name);
    }
    return true;
  } finally {
    try {
      if (operation.upload && operation.scratch) await rm(operation.scratch, { recursive: true, force: true });
    } finally { operations.delete(requestId); }
  }
}

async function receive(req: IncomingMessage, operation: Operation & Upload, signal: AbortSignal) {
  let path = operation.installationPath;
  if (!path) {
    const dataDirectory = dirname(backupDirectory);
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    operation.scratch = await mkdtemp(join(dataDirectory, '.backup-transfer-'));
    path = join(operation.scratch, 'archive');
  }
  signal.throwIfAborted();
  await using handle = await open(path, 'wx+', 0o600);
  const writer = handle.createWriteStream({ autoClose: false });
  try {
    await pipeline(req, writer, { signal });
    await inspect(handle, operation.upload, signal);
    signal.throwIfAborted();
  } finally { writer.destroy(); }
}

async function send(res: ServerResponse, { directory, file, version }: Operation & Download, signal: AbortSignal) {
  using folder = openDestination(directory);
  await using handle = await openBackup(join(folder.path, file));
  const stat = await handle.stat({ bigint: true });
  if (!stat.isFile() || backupVersion(directory, stat) !== version) throw new InvalidArchive();
  await inspect(handle, undefined, signal);
  signal.throwIfAborted();
  res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': Number(stat.size), 'Cache-Control': 'no-store' });
  await pipeline(Readable.from(fileChunks(handle), { objectMode: false }), res, { signal });
}

export async function transfer(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const match = route.exec(req.url ?? '');
  const operation = match && operations.get(match[1]);
  if (!match || !operation || operation.finishing || (match[2] && !operation.upload)) { res.writeHead(404).end(); return; }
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
    operation.transferring = operation.upload ? receive(req, operation, signal) : send(res, operation, signal);
    await operation.transferring;
    operation.success = true;
    if (operation.upload) res.writeHead(201).end();
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent || signal.aborted) res.destroy();
    else res.writeHead(error instanceof InvalidArchive ? 422 : !operation.upload && missingBackup(error) ? 404 : 500).end();
  }
}
