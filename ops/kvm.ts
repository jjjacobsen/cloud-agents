import { execFile, spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, readdir, rename, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { arch as cpuArch, availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { guestBackupSocket } from '../packages/protocol/index.ts';
import type { CreateVmState, KvmCreationStage } from '../packages/protocol/provisioning.ts';
import { linuxAvailableMemory, sampleResources } from '../packages/protocol/resources.ts';
import { maintenanceLimit, revision } from '../packages/protocol/revision.ts';
import { backupMetadata, extractArchive, uploadArchive } from './archive.ts';
import { createMachine, deleteMachine, enableMachine, guestOptions, machineState, prepareMachineStorage, readMachineConfig,
  resizeMachine, restoreMachine, stampMachineRevision, startMachine, stopMachine, verifyGuest, type KvmConfig } from './kvm-machine.ts';

const dir = '/var/lib/cloud-agents-kvm';
const vmsDir = join(dir, 'vms');
const sourceDir = fileURLToPath(new URL('..', import.meta.url));
const runnerLink = join(sourceDir, 'ops/runner-link.ts');
const socketPath = '/var/lib/cloud-link/client.sock';
const webPort = process.env.CLOUD_KVM_LOCAL === '1' ? 4310 : 4311;
const validId = (value: unknown): value is string => typeof value === 'string' && value.length === 15 && /^ca-[a-f0-9]{12}$/.test(value);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const validRevision = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const GiB = 2 ** 30;
const minute = 60_000;
const exec = promisify(execFile);
const quote = (part: string) => "'" + part.replaceAll("'", "'\\''") + "'";
const instance = (id: string) => join(vmsDir, id);
const receiptFile = (id: string) => join(vmsDir, `.create-${id}.json`);
const guestTarget = (id: string) => `ubuntu@${id}`;

class ActionError extends Error {}
type Sizes = { cpus: unknown; memory: unknown; disk: unknown };
type Maintenance = 'update' | 'upgrade';
type Manage = { id: string; requestId: string } & ({ action: 'resize' } & Sizes |
  { action: 'start' | 'stop' | 'restart' | 'delete' | 'backup' | 'restore' | 'attach-android' | 'detach-android' | Maintenance });
type Receipt = { request: string; ready: boolean };

const check = process.argv[2] === '--check' && process.argv.length <= 4;
const hostConfig = JSON.parse(await readFile(check && process.argv[3] ? process.argv[3] : join(dir, 'config.json'), 'utf8'));
const { host } = hostConfig;
const cpu = cpuArch();
const arch = cpu === 'arm64' ? 'aarch64' : cpu === 'x64' ? 'x86_64' : undefined;
if (process.platform !== 'linux' || process.getuid?.() !== 0 || !arch ||
    typeof host !== 'string' || host.length > 32 || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(host)?.[0] !== host ||
    Object.keys(hostConfig).length !== 1 || !validRevision.test(revision) || !check && process.argv.length !== 2) {
  throw new Error('Expected a registered Linux KVM root worker on a supported architecture with a source revision');
}
if (check) process.exit(0);
const hostArch: KvmConfig['arch'] = arch;
await prepareMachineStorage();

async function entry(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function saveReceipt(id: string, value: Receipt) {
  const path = receiptFile(id);
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
  await rename(temporary, path);
}

async function receipt(id: string): Promise<Receipt | undefined> {
  try {
    return JSON.parse(await readFile(receiptFile(id), 'utf8'));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
}

async function forgetCreation(id: string) {
  await unlink(receiptFile(id)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function ssh(id: string, command: string, timeout = 15_000, input?: Buffer) {
  const result = exec('/usr/bin/ssh', [...await guestOptions(id), '-o', 'ClearAllForwardings=yes', guestTarget(id), command],
    { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 });
  if (input) {
    result.child.stdin!.on('error', () => {}); // SSH exit status reports an incomplete upload.
    result.child.stdin!.end(input);
  } else result.child.stdin!.end();
  return (await result).stdout;
}

async function runnerArchive() {
  // The installed tree has no dependencies or installation data.
  return (await exec('/usr/bin/tar', ['-cf', '-', '-C', sourceDir, 'apps/runner', 'packages/protocol', 'images/base'],
    { encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
}

function guestScript(action: 'provision' | 'grant' | Maintenance) {
  return `sudo -n -H timeout -k 30s ${action === 'upgrade' ? '45m' : '15m'} /bin/bash -euo pipefail -c ${quote(`
    case "$1" in
      provision)
        umask 022
        install -d /opt/cloud-agents
        tar --no-same-owner -xf - -C /opt/cloud-agents
        bash /opt/cloud-agents/images/base/provision.sh
        ;;
      grant)
        file=$(mktemp /etc/sudoers.d/.cloud-agent-admin.XXXXXXXX)
        trap 'rm -f "$file"' EXIT
        echo 'agent ALL=(root) NOPASSWD: ALL' > "$file"
        chmod 440 "$file"
        visudo -cf "$file"
        mv -T "$file" /etc/sudoers.d/cloud-agent-admin
        ;;
      update|upgrade)
        stage=$(mktemp -d /opt/cloud-agents-refresh.XXXXXXXX)
        trap 'rm -rf -- "$stage"' EXIT
        umask 022
        mkdir "$stage/source"
        tar --no-same-owner -xf - -C "$stage/source"
        bash "$stage/source/images/base/update.sh" "$1" "$stage"
        ;;
    esac
  `)} -- ${action}`;
}

async function resetClone(id: string) {
  await ssh(id, `sudo -n /bin/bash -euo pipefail -c ${quote(`
    systemctl stop cloud-runner.service
    listening=$(ss -xHl src ${socketPath})
    test -z "$listening"
    shopt -s nullglob
    state=/home/cloud-runner/.local/state/cloud-agents
    copied=("$state/$1".sqlite* "$state/$1"-real.sqlite* "$state/$1"-profile.json*)
    (( \${#copied[@]} == 0 ))
  `)} -- ${id}`);
}

function runnerStatus(id: string) {
  return ssh(id, `sudo -n -u cloud-runner /usr/local/bin/node -e ${quote(
    `require('node:net').connect(${JSON.stringify(guestBackupSocket)}).pipe(process.stdout)`,
  )}`);
}

async function checkIdle(id: string) {
  const status = await runnerStatus(id).catch(() => '');
  if (status === 'busy\n') throw new ActionError('Guest has active work. Rerun after work finishes');
  if (status !== 'idle\n') throw new ActionError('Could not check for active guest work');
}

let state: CreateVmState | undefined;
let socket: WebSocket;
let exclusive = false;
let active: string | undefined;
const maintaining = new Set<string>();
const linking = new Map<string, Promise<void>>();
const links = new Map<string, { child: ReturnType<typeof spawn>; closed: Promise<void> }>();

function send(message: object) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

async function dropLink(id: string) {
  await linking.get(id)?.catch(() => {});
  const link = links.get(id);
  if (link) {
    link.child.kill();
    await link.closed;
  }
}

function ensureLink(id: string) {
  if (links.has(id)) return;
  const pending = linking.get(id);
  if (pending) return pending;
  const start = (async () => {
    await verifyGuest(id);
    await ssh(id, `set -e; if [ -S ${socketPath} ]; then listening=$(ss -xHl src ${socketPath}); test -z "$listening"; unlink ${socketPath}; fi`);
    // Keep CLOUD_KVM_LOCAL in the process environment for the link as well as archive transfers.
    const child = spawn(process.execPath, [runnerLink, id, socketPath, '--relay-key', join(dir, 'broker-relay.key'), '--target', guestTarget(id),
      ...await guestOptions(id), '-o', 'ExitOnForwardFailure=yes'], { stdio: 'ignore' });
    const closed = new Promise<void>(resolve => {
      child.on('error', () => {}); // close also follows a spawn error.
      child.once('close', () => { links.delete(id); resolve(); });
    });
    links.set(id, { child, closed });
  })().finally(() => linking.delete(id));
  linking.set(id, start);
  return start;
}

async function ready(id: string) {
  const until = Date.now() + 2 * minute;
  do {
    try {
      await ensureLink(id);
      await ssh(id, `set -e
        /usr/local/bin/node -e ${quote(`
          require('node:http').get({ socketPath: '${socketPath}', path: '/health' }, res => process.exit(res.statusCode === 403 ? 0 : 1))
            .on('error', () => process.exit(1));
        `)}
        systemctl is-active --quiet cloud-runner.service || sudo -n systemctl start --no-block cloud-runner.service
      `);
      const status = await runnerStatus(id);
      if (status === 'idle\n' || status === 'busy\n') return;
    } catch { /* The link and runner may still be starting. */ }
    await delay(2000);
  } while (Date.now() < until);
  throw new ActionError('The runner or its scoped link did not start');
}

async function collectInventory() {
  const [storage, availableMemory, directories, resources] = await Promise.all([
    statfs(vmsDir), linuxAvailableMemory(), readdir(vmsDir, { withFileTypes: true }),
    sampleResources().catch(() => { console.error('Could not sample KVM resources'); }),
  ]);
  const entries = await Promise.all(directories.filter(file => file.isDirectory() && validId(file.name)).map(async ({ name: id }) => {
    const config = await readMachineConfig(id).catch(() => { console.error(`Invalid configuration for KVM VM ${id}`); });
    if (!config) return;
    const [{ status, isolated }, creation] = await Promise.all([machineState(id), receipt(id)]);
    const { cpus, memory, disk, arch, revision } = config;
    const complete = creation?.ready !== false && validRevision.test(revision);
    return { isolated, vm: { id, status, isolated: isolated && complete, cpus, memory, disk, arch, revision } };
  }));
  const vms = entries.flatMap(entry => entry ? [entry.vm] : []);
  for (const id of new Set([...links.keys(), ...linking.keys()])) {
    const entry = entries.find(entry => entry?.vm.id === id);
    if (!entry?.isolated || (!entry.vm.isolated && active !== id && !maintaining.has(id))) void dropLink(id);
  }
  for (const vm of vms) {
    if (vm.status === 'running' && vm.isolated && active !== vm.id && !maintaining.has(vm.id)) {
      void ensureLink(vm.id)?.catch(() => {}); // Retry on the next inventory poll.
    }
  }
  // Leave room for the host even when sparse disks and guest memory fill up.
  const memory = totalmem() / GiB;
  const committed = vms.reduce((sum, vm) => sum + (vm.status === 'stopped' ? 0 : vm.memory), 0);
  const remaining = await Promise.all(vms.map(async vm => {
    const disk = await lstat(join(instance(vm.id), 'disk'));
    return Math.max(0, vm.disk - disk.blocks * 512 / GiB);
  }));
  const unallocated = remaining.reduce((sum, size) => sum + size, 0);
  return { type: 'inventory', kind: 'kvm', arch: hostArch, revision, cpus: availableParallelism(), memory,
    availableMemory: Math.max(0, Math.min(availableMemory / GiB, memory - committed) - 1),
    disk: storage.blocks * storage.bsize / GiB,
    availableDisk: Math.max(0, storage.bavail * storage.bsize / GiB - unallocated - 2), vms, resources };
}

let reading: ReturnType<typeof collectInventory> | undefined;
function refresh() {
  return reading ??= collectInventory().then(result => { send(result); return result; }).finally(() => { reading = undefined; });
}

async function fresh() {
  await reading?.catch(() => {});
  return refresh();
}

function logInventoryError() {
  console.error('Could not refresh KVM inventory');
}

function size(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ActionError('Check CPU, memory and disk sizes against available host resources');
  }
  return value;
}

async function requestedSizes(sizes: Sizes, prior?: KvmConfig) {
  const capacity = await fresh();
  return {
    cpus: size(sizes.cpus, 1, Math.min(64, Math.max(capacity.cpus, prior?.cpus ?? 0))),
    memory: size(sizes.memory, 1, Math.min(512, Math.max(capacity.availableMemory, prior?.memory ?? 0))),
    disk: size(sizes.disk, prior?.disk ?? 8, Math.min(4096, capacity.availableDisk + (prior?.disk ?? 0))),
  };
}

async function stop(id: string) {
  await dropLink(id);
  await stopMachine(id);
}

async function abortBoot(id: string) {
  await dropLink(id);
  const { status } = await machineState(id);
  if (status === 'running') await stopMachine(id);
  else if (status !== 'stopped') throw new ActionError('Could not verify VM state after boot failed');
}

async function updateGuest(id: string, action: Maintenance) {
  const archive = await runnerArchive();
  const output = await ssh(id, guestScript(action), (action === 'upgrade' ? 46 : 16) * minute, archive).catch(error => {
    const stage = error.stderr?.match(/^cloud-agents-maintenance-failed: ([a-z-]+)$/m)?.[1];
    if (stage === 'busy') throw new ActionError('Guest has active work. Rerun after work finishes');
    throw new ActionError(`Could not ${action} the VM${stage ? ' at ' + stage : ''}`);
  });
  return action === 'upgrade' && output.split('\n').includes('reboot-required');
}

async function start(id: string, config: KvmConfig, previousBoot?: string, report?: (stage: KvmCreationStage) => void) {
  await dropLink(id);
  try {
    const currentBoot = await startMachine(id, report);
    if (previousBoot === currentBoot) throw new ActionError('Could not verify a new guest boot');
    if (config.revision !== revision) {
      report?.('update-runner');
      await updateGuest(id, 'update');
    }
    report?.('start-runner');
    await ready(id);
    report?.('finish-setup');
    if (config.revision !== revision) await stampMachineRevision(id, revision);
    await enableMachine(id);
  } catch (cause) {
    await abortBoot(id);
    throw cause;
  }
}

async function restart(id: string, config: KvmConfig) {
  const previousBoot = await verifyGuest(id);
  await stop(id);
  await start(id, config, previousBoot);
}

let rebooting = Promise.resolve();
function rebootAfterUpgrade(id: string, config: KvmConfig) {
  // Upgrade scripts run in parallel. The hypervisor admits one lifecycle change at a time.
  const reboot = rebooting.then(() => restart(id, { ...config, revision }));
  rebooting = reboot.catch(() => {});
  return reboot;
}

async function create(id: string, sizes: Sizes, source?: string) {
  if (state?.id === id && state.status === 'creating') return send(state);
  if (exclusive || maintaining.size) return send({ type: 'state', id, status: 'failed' });
  exclusive = true;
  active = id;
  let stage: KvmCreationStage = 'check-request';
  function report(next: KvmCreationStage) {
    stage = next;
    state = { type: 'state', id, status: 'creating', stage };
    send(state);
  }
  report(stage);
  let done = false;
  let bootAttempted = false;
  try {
    const request = JSON.stringify({ ...sizes, source });
    const prior = await receipt(id);
    if (await entry(instance(id))) {
      if (prior?.request !== request) throw new ActionError('Create conflicts with an existing VM');
      const vm = await machineState(id);
      if (!prior.ready) {
        if (vm.status === 'running') await stop(id);
        throw new ActionError('Previous VM setup did not complete. Check the VM on the KVM host');
      }
      const config = await readMachineConfig(id);
      if (!config) throw new ActionError('Missing VM configuration');
      if (vm.status === 'stopped') await start(id, config, undefined, report);
      else if (vm.status === 'running' && vm.isolated) {
        report('start-runner');
        await ready(id);
      } else throw new ActionError('Could not verify the existing VM state');
      done = true;
      return;
    }
    if (source === id) throw new ActionError('Choose a new VM ID');
    const config = { ...await requestedSizes(sizes), arch: hostArch, revision: 'unknown' };
    let original: KvmConfig | undefined;
    if (source) {
      original = await readMachineConfig(source);
      if (!original || original.arch !== hostArch || (await receipt(source))?.ready === false ||
          (await machineState(source)).status !== 'stopped') throw new ActionError('Duplicate requires a stopped managed VM');
      if (original.cpus !== config.cpus || original.memory !== config.memory || original.disk !== config.disk) {
        throw new ActionError('Duplicate must use the source VM sizes');
      }
    }
    // Record ownership before the hypervisor can publish a partial VM. Never link it on a later worker boot.
    await saveReceipt(id, { request, ready: false });
    await createMachine(id, config, source, report);
    bootAttempted = true;
    await startMachine(id, report);
    if (original) {
      report('prepare-clone');
      await resetClone(id);
      if (original.revision !== revision) {
        report('update-runner');
        await updateGuest(id, 'update');
      }
    } else {
      report('install-runner');
      await ssh(id, guestScript('provision'), 16 * minute, await runnerArchive());
      await ssh(id, guestScript('grant'));
    }
    report('start-runner');
    await ready(id);
    report('finish-setup');
    await stampMachineRevision(id, revision);
    await enableMachine(id);
    await saveReceipt(id, { request, ready: true });
    done = true;
  } catch (cause) {
    console.error(`KVM create ${id} (${stage}): ${cause instanceof ActionError ? cause.message : 'Could not create the VM'}`);
    if (bootAttempted) await abortBoot(id).catch(() => console.error(`Could not return ${id} to its stopped state`));
  } finally {
    await fresh().catch(logInventoryError);
    state = { type: 'state', id, status: done ? 'ready' : 'failed', stage };
    exclusive = false;
    active = undefined;
    send(state);
  }
}

async function backup(id: string, requestId: string, config: KvmConfig, running: boolean) {
  const metadata = await backupMetadata(requestId, id, host).catch(() => { throw new ActionError('Could not get backup metadata'); });
  if (running) await checkIdle(id);
  try {
    if (running) await stop(id);
    if ((await machineState(id)).status !== 'stopped') throw new ActionError('VM did not stop');
    await uploadArchive(requestId, instance(id), metadata, 'kvm').catch(() => { throw new ActionError('Could not upload the VM backup'); });
  } finally {
    if (running) {
      try {
        const { status } = await machineState(id);
        if (status === 'stopped') await start(id, config);
        else if (status === 'running') {
          await ready(id);
          await enableMachine(id);
        } else throw new Error('Unknown VM state');
      } catch {
        throw new ActionError('Could not return the VM to its running state after backup');
      }
    }
  }
}

async function restore(id: string, requestId: string) {
  if (await entry(instance(id)) && (await machineState(id)).status !== 'stopped') {
    throw new ActionError('Restore requires a stopped managed VM');
  }
  const stage = await mkdtemp(join(vmsDir, '.restore-'));
  try {
    await extractArchive(requestId, stage, id, host, 'kvm').catch(() => { throw new ActionError('Could not extract the VM backup for this host'); });
    await dropLink(id);
    await restoreMachine(id, stage);
    await forgetCreation(id);
  } finally {
    await rm(stage, { recursive: true }).catch(() => console.error('Could not clean up KVM restore staging'));
  }
}

async function apply(request: Manage) {
  const { id, action, requestId } = request;
  if (action === 'restore') {
    await restore(id, requestId);
    return { expected: 'stopped' };
  }
  const config = await readMachineConfig(id);
  if (!config) throw new ActionError('VM is not managed by the KVM worker');
  const { status, isolated } = await machineState(id);
  if (status === 'unknown') throw new ActionError('Could not verify VM state');
  if (action === 'delete') {
    if (status !== 'stopped') throw new ActionError('Stop the VM before deleting it');
    await dropLink(id);
    await deleteMachine(id);
    await forgetCreation(id);
    return { expected: undefined };
  }
  const incomplete = (await receipt(id))?.ready === false;
  if (action === 'stop') {
    if (status !== 'running') throw new ActionError('Start the VM first');
    // A guest without isolation or completed setup may not have a reachable runner.
    if (isolated && !incomplete && config.revision !== 'unknown') await checkIdle(id);
    await stop(id);
    return { expected: 'stopped' };
  }
  if (incomplete) throw new ActionError('VM setup did not complete. Check the VM on the KVM host');
  if (status === 'running' && !isolated) throw new ActionError('Could not verify VM isolation');
  if (action === 'backup') {
    await backup(id, requestId, config, status === 'running');
    return { expected: status };
  }
  const stopped = action === 'start' || action === 'resize';
  if (status !== (stopped ? 'stopped' : 'running')) throw new ActionError(stopped ? 'Stop the VM first' : 'Start the VM first');
  if (action === 'resize') {
    const sizes = await requestedSizes(request, config);
    await resizeMachine(id, { ...config, ...sizes });
    return { expected: 'stopped' };
  }
  if (action === 'start') {
    if (config.memory > (await fresh()).availableMemory) throw new ActionError('Not enough host memory to start the VM');
    await start(id, config);
    return { expected: 'running' };
  }
  await checkIdle(id);
  if (action === 'restart') {
    await restart(id, config);
    return { expected: 'running' };
  }
  if (action === 'update' || action === 'upgrade') {
    const rebooted = await updateGuest(id, action);
    if (rebooted) await rebootAfterUpgrade(id, config);
    else await ready(id);
    await stampMachineRevision(id, revision);
    return { expected: 'running', rebooted };
  }
  throw new ActionError('Android is not supported on KVM');
}

async function manage(request: Manage) {
  const { id, action, requestId } = request;
  const maintenance = action === 'update' || action === 'upgrade';
  let error: string | undefined;
  let rebooted: boolean | undefined;
  if (action === 'attach-android' || action === 'detach-android') error = 'Android is not supported on KVM';
  else if (exclusive || (maintenance ? maintaining.has(id) || maintaining.size >= maintenanceLimit : maintaining.size > 0)) error = 'Host is busy';
  else {
    if (maintenance) maintaining.add(id);
    else { exclusive = true; active = id; }
    try {
      const result = await apply(request);
      const vm = (await fresh()).vms.find(vm => vm.id === id);
      if (vm?.status !== result.expected) throw new ActionError('VM did not reach the requested state');
      if (result.expected === 'running' && !vm?.isolated) throw new ActionError('Could not verify VM isolation');
      if (action === 'resize' && (vm?.cpus !== request.cpus || vm?.memory !== request.memory || vm?.disk !== request.disk)) {
        throw new ActionError('VM inventory does not match the requested sizes');
      }
      rebooted = result.rebooted;
    } catch (cause) {
      error = cause instanceof ActionError ? cause.message : `Could not ${action} the KVM guest`;
      console.error(`${id}: ${error}`);
      await fresh().catch(logInventoryError);
    } finally {
      if (maintenance) maintaining.delete(id);
      else { exclusive = false; active = undefined; }
    }
  }
  send({ type: 'managed', id, requestId, action, ok: !error, error, rebooted });
}

function receive(data: unknown) {
  if (typeof data !== 'string' || data.length > 1024) return;
  let message;
  try { message = JSON.parse(data); } catch { return; }
  if (!validId(message?.id)) return;
  const { type, id, cpus, memory, disk, source, action, requestId } = message;
  const fields = Object.keys(message).length;
  if (type === 'create' && (fields === 5 && source === undefined || fields === 6 && validId(source))) {
    void create(id, { cpus, memory, disk }, source);
  } else if (type === 'manage' && typeof requestId === 'string' && requestId.length === 36 && uuid.test(requestId)) {
    if (action === 'resize' && fields === 7) void manage({ id, requestId, action, cpus, memory, disk });
    else if (fields === 4) {
      switch (action) {
        case 'start': case 'stop': case 'restart': case 'delete': case 'backup': case 'restore':
        case 'attach-android': case 'detach-android': case 'update': case 'upgrade':
          void manage({ id, requestId, action });
      }
    }
  }
}

function connect() {
  const connection = socket = new WebSocket(`ws://127.0.0.1:${webPort}/host/${host}`);
  connection.onopen = () => {
    if (state) send(state);
    void refresh().catch(logInventoryError);
  };
  connection.onclose = () => setTimeout(connect, 1500);
  connection.onmessage = ({ data }) => receive(data);
}

connect();
setInterval(() => { if (socket.readyState === WebSocket.OPEN) void refresh().catch(logInventoryError); }, 10_000);
