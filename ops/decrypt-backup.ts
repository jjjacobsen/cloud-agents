import { createPrivateKey, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decryptBackup } from '../apps/client/backup-encryption.ts';

async function recoverySecret() {
  if (!process.stdin.isTTY) throw new Error('Use a private terminal to enter the recovery secret');
  const silent = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const input = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  input.once('SIGINT', () => input.close());
  process.stderr.write('Recovery secret (hidden): ');
  try {
    for await (const line of input) return Buffer.from(line.trim(), 'base64');
    throw new Error('No recovery secret entered');
  } finally {
    input.close();
    process.stderr.write('\n');
  }
}

async function main() {
  const [archive, destination, extra] = process.argv.slice(2);
  if (!archive || !destination || extra) throw new Error('Usage: node ops/decrypt-backup.ts ARCHIVE OUTPUT');
  const output = resolve(destination);
  const directory = dirname(output);
  const folder = await stat(directory);
  if (!folder.isDirectory() || folder.mode & 0o077) throw new Error('Output directory must exist and be private');
  const secret = await recoverySecret();
  const key = (() => {
    try { return createPrivateKey({ key: secret, format: 'der', type: 'pkcs8' }); }
    finally { secret.fill(0); }
  })();
  await using source = await open(archive, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (!(await source.stat()).isFile()) throw new Error('Choose a regular encrypted archive');
  const temporary = join(directory, `.${randomUUID()}.part`);
  await using handle = await open(temporary, 'wx', 0o600);
  try {
    const reader = source.createReadStream();
    const writer = handle.createWriteStream({ autoClose: false });
    try {
      await pipeline(decryptBackup(reader, key), writer);
      await handle.sync();
    } finally { writer.destroy(); }
    await link(temporary, output);
  } finally { await rm(temporary, { force: true }); }
}

void main().catch(error => {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Could not decrypt or save the backup');
  process.exitCode = 1;
});
