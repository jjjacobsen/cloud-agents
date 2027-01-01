import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, createReadStream, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, renameSync, rmSync, statSync, unlinkSync, type BigIntStats,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { encryptBackup } from './backup-encryption.ts';
import { settingsStore } from './settings.ts';

export const backupDirectory = resolve(homedir(), '.local', 'share', 'cloud-agents-client', 'backups');
const uuid = '[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}';
export const vmFilename = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,247}\.tar\.gz$/;
export const installationFilename = new RegExp(`^installation-(?:${uuid}|rolling)\\.tar$`);
export const encryptedFilename = new RegExp(`^backup-${uuid}\\.enc$`);
export const validFilename = (file: string) => vmFilename.test(file) || installationFilename.test(file) || encryptedFilename.test(file);

type Destination = { directory: string; selected: boolean; identity?: string };
type Config = { destinations: Destination[]; publicKey?: string };
let initialized = false;

function store() {
  const db = settingsStore();
  if (!initialized) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS backup_storage (
        id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS encrypted_backups (
        file TEXT PRIMARY KEY, installation INTEGER NOT NULL, slot TEXT UNIQUE, name TEXT
      );
    `);
    initialized = true;
  }
  return db;
}

function config(): Config {
  const row = store().prepare('SELECT config FROM backup_storage WHERE id = 1').get();
  return row ? JSON.parse(row.config as string) : { destinations: [{ directory: backupDirectory, selected: true }] };
}

function identity(stat: BigIntStats) { return `${stat.dev}:${stat.ino}`; }

export function backupVersion(directory: string, stat: BigIntStats) {
  return createHash('sha256').update(`${directory}\0${identity(stat)}:${stat.ctimeNs}`).digest('hex');
}

export function missingBackup(error: unknown) {
  return ['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code!);
}

function pin(destination: Destination, write = false) {
  const { directory } = destination;
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  const path = `/proc/self/fd/${fd}`;
  const close = () => closeSync(fd);
  try {
    const stat = fstatSync(fd, { bigint: true });
    const id = identity(stat);
    if (destination.identity && id !== destination.identity) throw new Error('Backup directory changed or is not mounted');
    if (stat.mode & 0o077n) throw new Error('Backup directory must be private');
    accessSync(path, constants.X_OK | (write ? constants.W_OK : constants.R_OK));
    return { path, identity: id, sync: () => fsyncSync(fd), [Symbol.dispose]: close };
  } catch (error) {
    close();
    throw error;
  }
}

export function openDestination(directory: string) {
  const destination = config().destinations.find(item => item.directory === directory);
  if (!destination) throw new Error('Choose a configured backup location');
  return pin(destination);
}

export function backupStorageStatus() {
  const { destinations, publicKey } = config();
  return {
    encrypted: Boolean(publicKey),
    locations: destinations.map(destination => {
      const isDefault = destination.directory === backupDirectory;
      let error: string | undefined;
      try { using folder = pin(destination, destination.selected); }
      catch (cause) {
        if (!isDefault || !missingBackup(cause)) error = storageError(cause);
      }
      return { directory: destination.directory, selected: destination.selected, isDefault, error };
    }),
  };
}

export function storageError(error: unknown) {
  return error instanceof Error && !('code' in error) ? error.message : 'Backup directory is unavailable';
}

function importPublicKey(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 640) throw new Error('Invalid backup encryption key');
  const key = createPublicKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails?.modulusLength !== 3072 || key.asymmetricKeyDetails.publicExponent !== 65537n) {
    throw new Error('Invalid backup encryption key');
  }
  return key;
}

export function updateBackupStorage(body: Record<string, unknown>) {
  const next = config();
  const { destinations } = next;
  const { action, directory, selected } = body;
  if (action === 'encrypt') {
    if (body.saved !== true || next.publicKey) throw new Error('Save a new recovery secret before enabling encryption');
    next.publicKey = importPublicKey(body.publicKey).export({ format: 'der', type: 'spki' }).toString('base64');
  } else if (action === 'unencrypt') {
    if (body.confirmation !== true) throw new Error('Confirm that future backups will not be encrypted');
    delete next.publicKey;
  } else if (action === 'add') {
    if (typeof directory !== 'string' || !isAbsolute(directory) || /[\x00-\x1f\x7f]/.test(directory)) throw new Error('Enter an absolute directory path');
    const path = resolve(directory);
    if (destinations.some(item => item.directory === path)) throw new Error('Backup directory already configured');
    using folder = pin({ directory: path, selected: true }, true);
    const defaultStat = statSync(backupDirectory, { bigint: true, throwIfNoEntry: false });
    if (destinations.some(item => item.identity === folder.identity) || defaultStat && identity(defaultStat) === folder.identity) {
      throw new Error('Backup directory already configured');
    }
    destinations.push({ directory: path, identity: folder.identity, selected: true });
  } else if (action === 'remove' || action === 'select') {
    const index = destinations.findIndex(item => item.directory === directory);
    if (index < 0) throw new Error('Choose a configured backup location');
    const item = destinations[index];
    if (action === 'remove' && item.directory !== backupDirectory) destinations.splice(index, 1);
    else if (action === 'select' && typeof selected === 'boolean') item.selected = selected;
    else throw new Error('Invalid backup destination change');
  } else throw new Error('Invalid backup storage change');
  if (!destinations.some(item => item.selected)) throw new Error('Select at least one backup destination');
  store().prepare(`INSERT INTO backup_storage VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET config = excluded.config`).run(JSON.stringify(next));
  return backupStorageStatus();
}

export function encryptedLabel(file: string) {
  const row = store().prepare('SELECT installation, name FROM encrypted_backups WHERE file = ?').get(file);
  if (!row) return { kind: 'unknown' as const };
  return { kind: row.installation ? 'installation' as const : 'vm' as const, name: row.name as string | null };
}

type Staged = { folder: ReturnType<typeof pin>; temporary: string; target: string; previous?: string; published?: boolean };

export async function publishBackup(source: string, filename: string, replace: boolean, name?: string): Promise<void> {
  if (!vmFilename.test(filename) && !installationFilename.test(filename)) throw new Error('Invalid backup filename');
  const { publicKey, destinations } = config();
  const key = publicKey && importPublicKey(publicKey);
  // The web catalog maps encrypted rolling slots to opaque names on the backup media.
  const slot = publicKey && replace ? createHash('sha256').update(`${publicKey}\0${filename}`).digest('hex') : null;
  const existing = slot && store().prepare('SELECT file FROM encrypted_backups WHERE slot = ?').get(slot);
  const file = publicKey ? (existing ? existing.file as string : `backup-${randomUUID()}.enc`) : filename;
  const staged: Staged[] = [];
  const folders: ReturnType<typeof pin>[] = [];
  function discard() {
    try {
      for (const item of staged) {
        rmSync(item.temporary, { force: true });
        if (item.previous) rmSync(item.previous, { force: true });
      }
    } finally {
      for (const folder of folders) folder[Symbol.dispose]();
    }
  }
  try {
    for (const destination of destinations.filter(item => item.selected)) {
      if (destination.directory === backupDirectory) mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
      const folder = pin(destination, true);
      folders.push(folder);
      if (folders.slice(0, -1).some(item => item.identity === folder.identity)) throw new Error('Select distinct backup directories');
    }
    for (const folder of folders) {
      const temporary = join(folder.path, `.${randomUUID()}.part`);
      const item = { folder, temporary, target: join(folder.path, file) };
      // The private installation tar is already complete and mode 0600. Avoid copying it on the same filesystem.
      if (!key && folders.length === 1 && installationFilename.test(filename)) {
        try {
          linkSync(source, temporary);
          staged.push(item);
          await using archive = await open(temporary, 'r');
          await archive.sync();
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        }
      }
      await using handle = await open(temporary, 'wx', 0o600);
      staged.push(item);
      const writer = handle.createWriteStream({ autoClose: false });
      const input = createReadStream(source);
      try {
        await pipeline(key ? encryptBackup(input, key) : input, writer);
        await handle.sync();
      } finally { writer.destroy(); }
    }
    // Stage all copies first. Retain old rolling files until every destination succeeds.
    if (replace) for (const item of staged) {
      const stat = lstatSync(item.target, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) throw new Error('Backup target is not a regular file');
      const previous = join(item.folder.path, `.${randomUUID()}.previous`);
      linkSync(item.target, previous);
      item.previous = previous;
    }
    for (const item of staged) {
      if (replace) renameSync(item.temporary, item.target);
      else linkSync(item.temporary, item.target);
      item.published = true;
      item.folder.sync();
    }
    if (publicKey) {
      store().prepare(`INSERT INTO encrypted_backups (file, installation, slot, name) VALUES (?, ?, ?, ?)
        ON CONFLICT(file) DO UPDATE SET name = excluded.name`)
        .run(file, Number(installationFilename.test(filename)), slot, name ?? null);
    }
  } catch (error) {
    const failures = [error];
    for (const item of staged) if (item.published) {
      try {
        if (item.previous) renameSync(item.previous, item.target);
        else unlinkSync(item.target);
        item.folder.sync();
      } catch (rollbackError) {
        // Leave the previous file in place if rollback itself fails.
        failures.push(rollbackError);
      } finally { item.previous = undefined; }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Could not roll back backup publication');
    throw error;
  } finally { discard(); }
}
