import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Credential, CredentialStore } from '@earendil-works/pi-ai';
import { brokerProviders, type Connection } from '../../packages/protocol/broker.ts';

export const state = join(homedir(), '.local/state/cloud-agents-client');
const config = join(homedir(), '.config/cloud-agents');
const keyPath = join(config, 'broker.key');
const path = join(state, 'broker.sqlite');
mkdirSync(state, { recursive: true, mode: 0o700 });
mkdirSync(config, { recursive: true, mode: 0o700 });
if (!existsSync(path) && !existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' });
const key = readFileSync(keyPath);
if (key.length !== 32) throw new Error('Invalid broker key');
export const db = new DatabaseSync(path, { timeout: 1000 });
db.exec(`CREATE TABLE IF NOT EXISTS connections (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data BLOB NOT NULL) STRICT`);
export type Stored = { owner: string; connection: Connection; credential: Credential; billingKey?: string };

export function persist(item: Stored) {
  const { owner, connection: { id } } = item;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify([id, owner])));
  const body = Buffer.concat([nonce, cipher.update(JSON.stringify(item)), cipher.final(), cipher.getAuthTag()]);
  db.prepare('INSERT OR REPLACE INTO connections VALUES (?, ?, ?)').run(id, owner, body);
}

export const connections = new Map<string, Stored>();
for (const { id, owner, data } of db.prepare('SELECT * FROM connections').all() as { id: string; owner: string; data: Uint8Array }[]) {
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(JSON.stringify([id, owner])));
  cipher.setAuthTag(data.subarray(-16));
  const plaintext = Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]);
  const item: Stored = JSON.parse(plaintext.toString());
  if (brokerProviders.includes(item.connection.provider)) connections.set(id, item);
}

// A login writes to a private draft. Only publish it after Pi finishes and the device is still authorized.
export function credentialStore(provider: string, read: () => Credential | undefined, write: (credential: Credential) => void): CredentialStore {
  let pending = Promise.resolve();
  return {
    async read(id) { return id === provider ? read() : undefined; },
    async list() {
      const credential = read();
      return credential ? [{ providerId: provider, type: credential.type }] : [];
    },
    modify(id, update, options) {
      const task = pending.then(async () => {
        if (id !== provider) throw new Error('Unexpected credential provider');
        options?.signal?.throwIfAborted();
        const current = read();
        const next = await update(current);
        options?.signal?.throwIfAborted();
        if (next) write(next);
        return next ?? current;
      });
      pending = task.then(() => {}, () => {});
      return task;
    },
    async delete() { throw new Error('Remove the connection through its owner'); },
  };
}
