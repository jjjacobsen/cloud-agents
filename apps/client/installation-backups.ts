import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { revision } from '../../packages/protocol/revision.ts';
import { backupDeploymentActive } from './backup-schedule.ts';
import { publishBackup } from './backup-storage.ts';
import { captureInstallationVm, installationBackupActive, installationBackupBlock, installationVmPlan, lockInstallationBackup } from './provisioning.ts';
import { managedMachines } from './settings.ts';
import { maintenanceActive } from './system.ts';

const exec = promisify(execFile);
const backupHostLimit = 2;
const state = join(homedir(), '.local/state/cloud-agents-client');
const databases = ['settings.sqlite', 'auth.sqlite', 'automations.sqlite', 'handoffs.sqlite', 'notifications.sqlite', 'broker.sqlite'];
const units = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user');
const config = [
  [join(homedir(), '.config/cloud-agents/deploy.json'), 'deploy.json'],
  ...['cloud-agents-client.service', 'cloud-agents-broker.service'].map(name => [join(units, name), name]),
];
let queued = false;
let manualLast: number | undefined;
let manualError: string | undefined;

type Plan = NonNullable<ReturnType<typeof installationVmPlan>>;
type Prepare = () => Plan | undefined;

async function optionalFile(path: string) {
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Expected a regular file in web state or configuration');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

async function snapshotWeb(dir: string) {
  await mkdir(dir, { mode: 0o700 });
  await mkdir(join(dir, 'config'), { mode: 0o700 });
  for (const name of databases) {
    const path = join(state, name);
    if (!await optionalFile(path)) continue;
    const db = new DatabaseSync(path, { readOnly: true, timeout: 1_000 });
    try {
      await backup(db, join(dir, name));
      await chmod(join(dir, name), 0o600);
    } finally {
      db.close();
    }
  }
  for (const [path, name] of config) {
    if (await optionalFile(path)) {
      const destination = join(dir, 'config', name);
      await copyFile(path, destination);
      await chmod(destination, 0o600);
    }
  }
}

function owners() {
  return JSON.stringify(managedMachines().map(({ id, host }) => [id, host]));
}

async function captureVms(plan: Plan, stage: string) {
  const vms = plan.map(vm => ({ ...vm, archive: `vms/${vm.id}.tar.gz` }));
  const byHost = Map.groupBy(vms, vm => vm.host);
  const hosts = byHost.values();
  let failure: { error: unknown } | undefined;
  // Each worker owns one host at a time. Host backup operations are exclusive.
  await Promise.all(Array.from({ length: Math.min(backupHostLimit, byHost.size) }, async () => {
    for (const guests of hosts) {
      for (const vm of guests) {
        if (failure) return;
        try {
          await captureInstallationVm(vm, join(stage, vm.archive));
        } catch (error) {
          failure ??= { error };
          return;
        }
      }
    }
  }));
  if (failure) throw failure.error;
  return vms;
}

async function archive(plan: Plan, replace: boolean) {
  const inventory = owners();
  const stage = await mkdtemp(join(state, 'installation-backup-'));
  try {
    const created = new Date().toISOString();
    await snapshotWeb(join(stage, 'web'));
    await mkdir(join(stage, 'vms'), { mode: 0o700 });
    const vms = await captureVms(plan, stage);
    if (installationBackupBlock() || owners() !== inventory) {
      throw new Error('The managed VM inventory changed during the backup');
    }
    await writeFile(join(stage, 'manifest.json'), JSON.stringify({ version: 1, revision, created, vms }, null, 2) + '\n', { mode: 0o600 });
    const source = join(stage, 'installation.tar');
    await writeFile(source, '', { flag: 'wx', mode: 0o600 });
    await exec('tar', ['-cf', source, '-C', stage, 'manifest.json', 'web', 'vms'], { env: { ...process.env, TAR_OPTIONS: '' } });
    await publishBackup(source, replace ? 'installation-rolling.tar' : `installation-${randomUUID()}.tar`, replace);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export function startInstallationBackup(prepare: Prepare, replace: boolean, begin: () => void, done: (error?: string) => void) {
  const blocked = installationBackupBlock();
  if (blocked) {
    begin();
    done(blocked);
    return true;
  }
  if (backupDeploymentActive() || maintenanceActive()) return false;
  const plan = prepare();
  if (!plan) return false;
  begin();
  const release = lockInstallationBackup();
  void archive(plan, replace).then(() => done(), () => done(installationBackupBlock() ??
    'Could not complete the full backup. Check host connectivity, VM state, and backup storage')).finally(release);
  return true;
}

export function queueInstallationBackup() {
  const blocked = installationBackupBlock();
  if (blocked) return blocked;
  if (queued || installationBackupActive()) return 'Full backup already queued or running';
  queued = true;
  manualError = undefined;
}

export function startManualInstallationBackups(prepare: Prepare) {
  setInterval(() => {
    if (queued) startInstallationBackup(prepare, false, () => { queued = false; }, error => {
      manualError = error;
      if (!error) manualLast = Date.now();
    });
  }, 5_000).unref();
}

export function installationBackupStatus() {
  return { queued, running: installationBackupActive(), last: manualLast, error: manualError, blocked: installationBackupBlock() };
}
