import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { version as installed } from '../packages/protocol/version.ts';

const run = promisify(execFile);
const base = join(homedir(), '.local/share/cloud-agents-client');
const current = join(base, 'current');
const releases = join(base, 'releases');
const version = process.argv[2];
if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new Error('Expected vX.Y.Z');

async function activate(path: string, expected: string) {
  const link = current + '.' + process.pid;
  await symlink(path, link);
  await rename(link, current);
  await run('systemctl', ['--user', 'restart', 'cloud-agents-client.service'], { timeout: 30_000 });
  for (let i = 0; i < 30; i++) {
    const response = await fetch('http://127.0.0.1:4312/health', {
      redirect: 'error', signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined);
    if (response?.ok && (await response.json()).version === expected) return;
    await delay(1_000);
  }
  throw new Error(`Web health did not report ${expected}`);
}

async function update() {
  if (installed === version) return;
  const previous = await readlink(current);
  await mkdir(releases, { recursive: true, mode: 0o700 });
  const next = await mkdtemp(join(releases, version + '-'));
  try {
    const url = `https://codeload.github.com/jjjacobsen/cloud-agents/tar.gz/refs/tags/${version}`;
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(120_000) });
    if (!response.ok || !response.body) throw new Error('Release download failed');
    const archive = join(next, 'release.tar.gz');
    await pipeline(response.body, createWriteStream(archive));
    await run('tar', ['-xzf', archive, '-C', next, '--strip-components=1', '--no-same-owner', '--no-same-permissions']);
    await rm(archive);
    const declared = await readFile(join(next, 'packages/protocol/version.ts'), 'utf8');
    if (/^\s*export const version = (['"])([^'"]+)\1;?\s*$/.exec(declared)?.[2] !== version) throw new Error('Version mismatch');
    const cwd = join(next, 'apps/client');
    await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd, timeout: 300_000 });
    await run(process.execPath, ['--check', 'server.ts'], { cwd });
    await activate(next, version);
  } catch (error) {
    if (await readlink(current) === next) await activate(previous, installed);
    await rm(next, { recursive: true, force: true });
    throw error;
  }
}

await update();
