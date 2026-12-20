import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const baseline = 'v0.1.0';
const tag = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const installDirectory = join(homedir(), '.local/share/cloud-agents/host');
const running = dirname(dirname(fileURLToPath(import.meta.url)));
const stateFile = join(installDirectory, 'state.json');
const current = join(installDirectory, 'current');
const exec = promisify(execFile);

export type Update = { jobId: string; action: 'stage' | 'rollback' | 'commit'; version: string; ids: string[]; requestId: string };
type Vm = { id: string; version: string; status: string };
type Transaction = {
  version: string; ids: string[]; key: string; previous: string; target: string;
  versions: Record<string, string>; touched: string[]; done: string[];
  phase: 'staging' | 'staged' | 'committed' | 'rolling-back' | 'rolled-back';
};
type HostState = { vms: Record<string, string>; update?: Transaction };
type Maintenance = {
  inventory(): Promise<Vm[]>;
  guest(id: string, action: 'stage' | 'rollback', key: string, source: string): Promise<void>;
};

export class UpdateError extends Error {}

export function validVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && tag.exec(value)?.[0] === value;
}

function load(): HostState {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { vms: {} };
  }
}

function save(state: HostState) {
  const temporary = `${stateFile}.${randomUUID()}`;
  try {
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, stateFile);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function vmVersions() {
  const { vms } = load();
  return (id: string) => Object.hasOwn(vms, id) ? vms[id] : baseline;
}

export function rememberVmVersion(id: string, version?: string) {
  const state = load();
  if (version) state.vms[id] = version;
  else delete state.vms[id];
  save(state);
}

export function updatePending() {
  const { update } = load();
  if (!update) return false;
  return (update.phase !== 'committed' && update.phase !== 'rolled-back') ||
    running !== join(installDirectory, readlinkSync(current));
}

async function selectRelease(release: string) {
  const temporary = `${current}.${randomUUID()}`;
  try {
    await symlink(release, temporary);
    await rename(temporary, current);
  } finally {
    await rm(temporary, { force: true });
  }
  return running !== join(installDirectory, release);
}

async function download(version: string, target: string) {
  if (!validVersion(version)) throw new UpdateError('Invalid release version');
  const destination = join(installDirectory, target);
  const temp = await mkdtemp(join(installDirectory, '.update-'));
  const source = join(temp, 'source');
  const archive = join(temp, 'release.tar.gz');
  try {
    await mkdir(source);
    const signal = AbortSignal.timeout(120_000);
    const response = await fetch(`https://codeload.github.com/jjjacobsen/cloud-agents/tar.gz/refs/tags/${version}`, { redirect: 'error', signal });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error('Release not found');
    }
    await pipeline(response.body, createWriteStream(archive, { mode: 0o600 }), { signal });
    await exec('/usr/bin/tar', ['-xzf', archive, '-C', source, '--strip-components', '1', '--no-same-owner', '--no-same-permissions'], { timeout: 60_000 });
    const declared = await readFile(join(source, 'packages/protocol/version.ts'), 'utf8');
    if (/^\s*export const version = (['"])([^'"]+)\1;?\s*$/.exec(declared)?.[2] !== version) throw new Error('Release version does not match its tag');
    await exec(process.execPath, [join(source, 'ops/host.ts'), '--check'], { timeout: 10_000 });
    for (const script of ['ops/create-vm.sh', 'ops/enable-mac.sh', 'ops/tunnel.sh', 'ops/update-vm.sh', 'images/base/update.sh']) {
      await exec('/bin/bash', ['-n', join(source, script)], { timeout: 10_000 });
    }
    await readFile(join(source, 'images/base/lima.yaml'));
    await rename(source, destination);
  } catch {
    throw new UpdateError(`Could not prepare trusted release ${version}`);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function stoppedVms(maintenance: Maintenance, ids: string[]) {
  const vms = await maintenance.inventory();
  const managed = vms.map(vm => vm.id).sort();
  if (managed.length !== ids.length || managed.some((id, i) => id !== ids[i])) throw new UpdateError('The managed VM list changed');
  if (vms.some(vm => vm.status !== 'stopped')) throw new UpdateError('Stop all managed VMs before updating');
  return vms;
}

export async function updateHost(request: Update, maintenance: Maintenance) {
  const { action, version } = request;
  const ids = request.ids.toSorted();
  const state = load();
  let transaction = state.update;
  const same = transaction?.key === request.jobId && transaction.version === version && transaction.ids.length === ids.length && transaction.ids.every((id, i) => id === ids[i]);

  if (action === 'stage') {
    const vms = await stoppedVms(maintenance, ids);
    if ((!same && updatePending()) || transaction?.phase === 'rolling-back') throw new UpdateError('Finish or roll back the pending update first');
    if (same && (transaction?.phase === 'staged' || transaction?.phase === 'committed' && vms.every(vm => vm.version === version))) return false;
    if (!same || transaction?.phase !== 'staging') {
      const key = request.jobId;
      transaction = state.update = {
        version, ids, key, previous: await readlink(current), target: `releases/${key}`,
        versions: Object.fromEntries(vms.map(vm => [vm.id, vm.version])), touched: [], done: [], phase: 'staging',
      };
      save(state);
    }
    const pending = transaction;
    const destination = join(installDirectory, pending.target);
    try {
      await readFile(join(destination, 'packages/protocol/version.ts'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await download(version, pending.target);
    }
    for (const { id } of vms) {
      if (pending.done.includes(id) || pending.versions[id] === version) continue;
      // Record the attempt before booting. A failed install may still need rollback.
      if (!pending.touched.includes(id)) {
        pending.touched.push(id);
        save(state);
      }
      await maintenance.guest(id, 'stage', pending.key, destination);
      state.vms[id] = version;
      pending.done.push(id);
      save(state);
    }
    pending.phase = 'staged';
    save(state);
    return false;
  }

  if (!transaction || !same) {
    if (action === 'rollback' && !updatePending()) return false;
    throw new UpdateError('No matching staged update');
  }
  if (action === 'commit') {
    if (transaction.phase !== 'staged' && transaction.phase !== 'committed') throw new UpdateError('The update is not staged');
    if (transaction.phase === 'staged' || updatePending()) await stoppedVms(maintenance, ids);
    const restart = await selectRelease(transaction.target);
    transaction.phase = 'committed';
    save(state);
    return restart;
  }
  if (transaction.phase === 'rolled-back') return selectRelease(transaction.previous);
  await stoppedVms(maintenance, ids);
  transaction.phase = 'rolling-back';
  save(state);
  const failures = [];
  for (const id of transaction.touched.slice().reverse()) {
    try {
      await maintenance.guest(id, 'rollback', transaction.key, running);
    } catch {
      failures.push(id);
      continue;
    }
    state.vms[id] = transaction.versions[id];
    transaction.touched.splice(transaction.touched.indexOf(id), 1);
    save(state);
  }
  if (failures.length) throw new UpdateError(`Could not roll back ${failures.join(', ')}`);
  const restart = await selectRelease(transaction.previous);
  transaction.phase = 'rolled-back';
  save(state);
  return restart;
}
