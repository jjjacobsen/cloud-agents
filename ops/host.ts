import { execFile, spawn } from 'node:child_process';
import type { StatsFs } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, statfs, unlink, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { guestBackupSocket } from '../packages/protocol/index.ts';
import { maintenanceLimit, revision } from '../packages/protocol/revision.ts';
import { isDeviceGesture, type DeviceGesture } from '../packages/protocol/viewer.ts';
import { backupMetadata, extractArchive, uploadArchive } from './archive.ts';

if (process.argv.length === 3 && process.argv[2] === '--check') {
  if (revision === 'unknown') throw new Error('Missing host revision');
  process.exit(0);
}

const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const host = process.argv[2];
if (process.argv.length !== 3 || !validName.test(host) || host.length > 32) {
  throw new Error('Expected one host ID');
}

const home = homedir();
const agents = join(home, 'Library', 'LaunchAgents');
const revisionsFile = join(home, '.local/share/cloud-agents/host/vm-revisions.json');
const limaHome = resolve(process.env.LIMA_HOME || join(home, '.lima'));
const domain = `gui/${userInfo().uid}`;
const linkPrefix = 'local.cloud-agents.link.';
const createScript = fileURLToPath(new URL('./create-vm.sh', import.meta.url));
const duplicateScript = fileURLToPath(new URL('./duplicate-vm.sh', import.meta.url));
const enableScript = fileURLToPath(new URL('./enable-mac.sh', import.meta.url));
const sudoScript = fileURLToPath(new URL('./allow-sudo.sh', import.meta.url));
const updateScript = fileURLToPath(new URL('./update-vm.sh', import.meta.url));
const env = { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH}` };
const exec = promisify(execFile);
const GiB = 2 ** 30;

type State = { type: 'state'; id: string; status: 'creating' | 'ready' | 'failed' };
type Vm = { id: string; revision: string; arch: string; status: 'running' | 'stopped' | 'unknown'; cpus: number; memory: number; disk: number };
type Inventory = { android?: { name: string; serial: string; assigned?: string; ready: boolean }; type: 'inventory'; revision: string; cpus: number; memory: number; availableMemory: number; disk: number; availableDisk: number; vms: Vm[] };
type Maintenance = 'update' | 'upgrade';
type Action = 'attach-android' | 'detach-android' | 'start' | 'stop' | 'restart' | 'delete' | 'backup' | 'restore' | Maintenance;
type Resize = { action: 'resize'; cpus: unknown; memory: unknown; disk: unknown };
type Manage = { id: string; requestId: string } & ({ action: Action } | Resize);
class ActionError extends Error {}

let state: State | undefined;
let socket: WebSocket;
let exclusive = false;
const maintaining = new Set<string>();
let androidWork: Promise<void> | undefined;
let reading: Promise<Inventory> | undefined;
let writingRevision = Promise.resolve();

function send(message: object, connection = socket) {
  if (connection.readyState !== WebSocket.OPEN) return false;
  connection.send(JSON.stringify(message));
  return true;
}

async function run(program: string, args: string[], timeout = 5_000) {
  return (await exec(program, args, { env, timeout, maxBuffer: 16 * 1024 * 1024 })).stdout;
}

async function vmRevisions(): Promise<Record<string, string>> {
  try {
    return JSON.parse(await readFile(revisionsFile, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return {};
  }
}

function rememberVmRevision(id: string, value: string) {
  const write = writingRevision.then(async () => {
    const revisions = await vmRevisions();
    if (value === 'unknown') delete revisions[id];
    else revisions[id] = value;
    const temporary = `${revisionsFile}.tmp`;
    await writeFile(temporary, JSON.stringify(revisions), { mode: 0o600 });
    await rename(temporary, revisionsFile);
  });
  // Return failures to their caller without blocking later writes.
  writingRevision = write.catch(() => {});
  return write;
}

async function managedVms(): Promise<Vm[]> {
  const files = await readdir(agents, { withFileTypes: true });
  const registered = new Set(files.filter(file => file.isFile() && file.name.startsWith(linkPrefix) && file.name.endsWith('.plist'))
    .map(file => file.name.slice(linkPrefix.length, -'.plist'.length))
    .filter(id => id.length <= 32 && validName.test(id)));
  if (!registered.size) return [];

  // Avoid inspecting unrelated instance configurations, even if one is broken.
  const names = (await run('limactl', ['list', '--quiet'])).trim().split('\n').filter(name => registered.has(name));
  if (!names.length) return [];
  const output = await run('limactl', ['list', '--json', ...names]);
  const revisions = await vmRevisions();
  return output.trim().split('\n').filter(Boolean).map(line => {
    const { name, arch, status, cpus, memory, disk } = JSON.parse(line);
    return {
      id: name, revision: Object.hasOwn(revisions, name) ? revisions[name] : 'unknown', arch: arch === 'aarch64' ? 'ARM64' : arch, status: status === 'Running' ? 'running' : status === 'Stopped' ? 'stopped' : 'unknown',
      cpus: cpus ?? 0, memory: (memory ?? 0) / GiB, disk: (disk ?? 0) / GiB,
    };
  });
}

async function filesystem(path: string): Promise<StatsFs> {
  try {
    return await statfs(path);
  } catch (error) {
    // Before the first VM, use the volume of the nearest existing parent.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    return filesystem(dirname(path));
  }
}

const androidDir = join(home, '.local/share/cloud-agents/android');
const androidPlist = join(agents, 'local.cloud-agents.android.plist');
const androidName = 'mobile-test';
const androidSerial = 'emulator-5560';
type AndroidViewport = { width: number; height: number; nativeWidth: number; nativeHeight: number };
type AndroidViewer = {
  connection: WebSocket; id: string; requestId: string; abort: AbortController;
  viewport?: AndroidViewport; framing?: boolean; gesturing?: boolean;
};
let androidViewer: AndroidViewer | undefined;

async function androidInventory() {
  const files: string[] = await readdir(androidDir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  if (!files.includes('cli')) return;
  const assigned = (await readdir(agents)).includes('local.cloud-agents.android.plist')
    ? (await run('/usr/bin/plutil', ['-extract', 'ProgramArguments.3', 'raw', androidPlist])).trim() : undefined;
  const ready = Boolean(assigned && files.includes('ready') &&
    await run('/bin/launchctl', ['print', domain + '/local.cloud-agents.android']).then(info => info.includes('state = running'), () => false));
  return { name: androidName, serial: androidSerial, assigned, ready };
}

async function checkedAndroid(id: string, signal: AbortSignal) {
  const android = await androidInventory();
  if (!android?.ready || android.assigned !== id) throw new Error('Android is not ready');
  signal.throwIfAborted();

  const options = { env, signal, timeout: 3_000, killSignal: 'SIGKILL' as const };
  const sdk = (await exec('mise', ['where', 'android-sdk@22.0'], options)).stdout.trim();
  const adb = join(sdk, 'platform-tools', 'adb');
  const { stdout: name } = await exec(adb, ['-s', androidSerial, 'emu', 'avd', 'name'], options);
  if (name.replaceAll('\r', '').trimEnd() !== `${androidName}\nOK`) throw new Error('Wrong Android emulator');
  return { adb, options };
}

async function captureAndroid(id: string, signal: AbortSignal) {
  const { adb, options } = await checkedAndroid(id, signal);
  const { stdout: png } = await exec(adb, ['-s', androidSerial, 'exec-out', 'screencap', '-p'], {
    ...options, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024,
  });
  // PNG signature and IHDR prefix precede the native width and height.
  if (png.length < 24 || png.subarray(0, 16).toString('hex') !== '89504e470d0a1a0a0000000d49484452') {
    throw new Error('Invalid Android frame');
  }
  const nativeWidth = png.readUInt32BE(16);
  const nativeHeight = png.readUInt32BE(20);
  if (!integer(nativeWidth, 1, 16_384) || !integer(nativeHeight, 1, 16_384)) throw new Error('Invalid Android screen size');
  const width = Math.min(500, nativeWidth);
  const height = Math.round(nativeHeight * width / nativeWidth / 2) * 2;
  if (height < 2) throw new Error('Invalid Android preview size');
  const conversion = exec('/opt/homebrew/bin/ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0',
    '-vf', `scale=${width}:${height}`, '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1',
  ], { ...options, encoding: 'buffer', maxBuffer: 512 * 1024 });
  const input = conversion.child.stdin!;
  input.on('error', () => {}); // FFmpeg exit status reports conversion failure.
  input.end(png);
  const { stdout: jpeg } = await conversion;
  if (!jpeg.length) throw new Error('Missing Android frame');
  return { data: jpeg.toString('base64'), viewport: { width, height, nativeWidth, nativeHeight } };
}

function closeAndroidViewer() {
  androidViewer?.abort.abort();
  androidViewer = undefined;
}

function queueAndroid(work: () => Promise<void>) {
  const task = Promise.resolve(androidWork).then(work).finally(() => {
    if (androidWork === task) androidWork = undefined;
  });
  androidWork = task;
}

function deviceFrame(connection: WebSocket, id: string, requestId: string) {
  const fail = () => { send({ type: 'viewerExit', id: requestId, error: 'Could not capture Android preview' }, connection); };
  if (exclusive || maintaining.size) return fail();
  if (androidViewer?.connection !== connection || androidViewer.id !== id || androidViewer.requestId !== requestId) {
    closeAndroidViewer();
    androidViewer = { connection, id, requestId, abort: new AbortController() };
  }
  const viewer = androidViewer;
  if (viewer.framing) return;
  viewer.framing = true;
  const signal = viewer.abort.signal;
  queueAndroid(async () => {
    try {
      signal.throwIfAborted();
      const { data, viewport } = await captureAndroid(id, signal);
      if (signal.aborted) return;
      viewer.viewport = viewport;
      const { width, height } = viewport;
      send({ type: 'viewerFrame', id: requestId, data, width, height, deviceControl: true }, connection);
    } catch {
      if (!signal.aborted) {
        closeAndroidViewer();
        fail();
      }
    } finally {
      viewer.framing = false;
    }
  });
}

function deviceGesture(viewer: AndroidViewer, event: DeviceGesture) {
  const { connection, id, requestId } = viewer;
  const result = (error?: string) => send({ type: 'viewerGesture', id: requestId, error }, connection);
  if (viewer.gesturing) return;
  if (exclusive || maintaining.size) return result('Host is busy');
  viewer.gesturing = true;
  const signal = viewer.abort.signal;
  queueAndroid(async () => {
    try {
      if (signal.aborted) return;
      const viewport = viewer.viewport;
      if (!viewport || event.width !== viewport.width || event.height !== viewport.height) {
        result('Android screen size changed. Try again');
        return;
      }
      const { adb, options } = await checkedAndroid(id, signal);
      const at = (x: number, y: number) => [
        String(Math.round(x * (viewport.nativeWidth - 1))), String(Math.round(y * (viewport.nativeHeight - 1))),
      ];
      const args = event.type === 'deviceTap' ? ['tap', ...at(event.x, event.y)]
        : ['swipe', ...at(event.x, event.y), ...at(event.endX, event.endY), '300'];
      signal.throwIfAborted();
      await exec(adb, ['-s', androidSerial, 'shell', 'input', ...args], options);
      if (!signal.aborted) result();
    } catch {
      if (!signal.aborted) result('Could not control Android');
    } finally {
      viewer.gesturing = false;
    }
  });
}

async function collectInventory(): Promise<Inventory> {
  const [hardware, pressure, storage, vms] = await Promise.all([
    run('/usr/sbin/sysctl', ['-n', 'hw.logicalcpu', 'hw.memsize']),
    run('/usr/bin/memory_pressure', ['-Q']),
    filesystem(limaHome),
    managedVms(),
  ]);
  const [cpus, bytes] = hardware.trim().split('\n').map(Number);
  const memory = bytes / GiB;
  const free = Number(pressure.match(/^System-wide memory free percentage: (\d+)%$/m)?.[1]);
  if (!(cpus > 0 && memory > 0 && free >= 0 && free <= 100)) throw new Error('Could not read host resources');
  return {
    type: 'inventory', android: await androidInventory(), revision, cpus, memory, availableMemory: memory * free / 100,
    disk: storage.blocks * storage.bsize / GiB, availableDisk: storage.bavail * storage.bsize / GiB, vms,
  };
}

function refreshInventory() {
  return reading ??= collectInventory().then(inventory => {
    send(inventory);
    return inventory;
  }).finally(() => { reading = undefined; });
}

async function freshInventory() {
  // Do not reuse a poll that may have started before the current operation.
  await reading?.catch(() => {});
  return refreshInventory();
}

function logInventoryError() {
  console.error('Could not refresh host inventory');
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

async function create(id: string, cpus: unknown, memory: unknown, disk: unknown, source?: string) {
  if (state?.id === id && (!source || state.status !== 'failed')) return send(state);
  if (state?.status === 'creating') return;
  if (exclusive || maintaining.size) {
    state = { type: 'state', id, status: 'failed' };
    send(state);
    return;
  }
  exclusive = true;
  state = { type: 'state', id, status: 'creating' };
  send(state);
  let ready = false;
  try {
    await androidWork;
    if (integer(cpus, 1, 64) && integer(memory, 1, 512) && integer(disk, 8, 4096)) {
      if (source) {
        await duplicate(id, source, cpus, memory, disk);
        ready = true;
      } else {
        const capacity = await freshInventory();
        if (cpus <= capacity.cpus && memory <= capacity.availableMemory && disk <= capacity.availableDisk && !capacity.vms.some(vm => vm.id === id)) {
          const created = await new Promise(resolve => {
            const child = spawn('/bin/bash', [createScript, id, String(cpus), String(memory), String(disk)], { stdio: 'ignore' });
            child.once('error', () => {}); // close also fires after a spawn error.
            child.once('close', code => resolve(code === 0));
          });
          if (created) {
            await rememberVmRevision(id, revision);
            ready = true;
          }
        }
      }
    }
  } catch (error) {
    console.error(error instanceof ActionError ? error.message : 'Could not create the VM');
  }
  await freshInventory().catch(logInventoryError);
  state = { type: 'state', id, status: ready ? 'ready' : 'failed' };
  exclusive = false;
  send(state);
}

async function step(error: string, program: string, ...args: string[]) {
  await run(program, args, 10 * 60_000).catch(() => { throw new ActionError(error); });
}

async function unload(target: string) {
  try {
    await run('/bin/launchctl', ['print', target]);
  } catch (error) {
    if ((error as { code?: number }).code === 113) return; // No such service.
    throw new ActionError('Could not inspect the VM LaunchAgent');
  }
  await step('Could not unload the VM LaunchAgent', '/bin/launchctl', 'bootout', target);
}

function linkService(id: string) {
  return `${domain}/${linkPrefix}${id}`;
}

function linkPlist(id: string) {
  return join(agents, `${linkPrefix}${id}.plist`);
}

async function vmStatus(id: string) {
  return (await managedVms()).find(vm => vm.id === id)?.status;
}

function limaService(id: string) {
  return `${domain}/io.lima-vm.autostart.${id}`;
}

async function disableAutostart(id: string) {
  await step('Could not disable VM automatic startup', 'limactl', 'autostart', 'disable', '--tty=false', id);
  await unload(limaService(id));
}

async function disableLink(id: string) {
  // Keep the link plist as the ownership record, but do not retry SSH while stopped.
  await step('Could not disable the VM tunnel', '/bin/launchctl', 'disable', linkService(id));
  await unload(linkService(id));
}

async function stop(id: string) {
  await step('Could not stop the VM', 'limactl', 'stop', '--tty=false', id);
  await disableAutostart(id);
  await disableLink(id);
}

async function maintainGuest(id: string, action: Maintenance) {
  const minutes = action === 'update' ? 12 : 48;
  const output = await run('/bin/bash', [updateScript, id, action], minutes * 60_000)
    .catch(error => {
      const stage = error.stderr?.match(/^cloud-agents-maintenance-failed: ([a-z-]+)$/m)?.[1];
      if (stage === 'busy') throw new ActionError('Guest has active work. Rerun after work finishes');
      throw new ActionError(`Could not ${action} the VM${stage ? ' at ' + stage : ''}`);
    });
  await rememberVmRevision(id, revision);
  return action === 'upgrade' && output.split(/\r?\n/).includes('rebooted');
}

async function start(id: string) {
  await disableLink(id);
  await step('Could not start the VM', 'limactl', 'start', '--tty=false', '--timeout=2m', id);
  try {
    const revisions = await vmRevisions();
    if (revision === 'unknown' || !Object.hasOwn(revisions, id) || revisions[id] !== revision) await maintainGuest(id, 'update');
  } catch (error) {
    await step('Could not stop the VM after its update failed', 'limactl', 'stop', '--tty=false', id);
    throw error;
  }
  await step('Could not enable VM automatic startup', 'limactl', 'autostart', 'enable', '--tty=false', id);
  await step('Could not enable the VM tunnel', '/bin/launchctl', 'enable', linkService(id));
  // Always replace legacy tunnels before granting access, including on restored disks.
  await step('Could not start the scoped VM tunnel and enable sudo', '/bin/bash', sudoScript, id);
}

async function checkBackupIdle(id: string) {
  const status = await run('/usr/bin/ssh', [
    '-nT', '-S', 'none', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ClearAllForwardings=yes',
    '-F', join(limaHome, id, 'ssh.config'), `lima-${id}`,
    `sudo -n -u cloud-runner /usr/local/bin/node -e 'require("node:net").connect(${JSON.stringify(guestBackupSocket)}).pipe(process.stdout)'`,
  ], 15_000).catch(() => '');
  if (status === 'busy\n') throw new ActionError('Guest has active work. Rerun after work finishes');
  if (status !== 'idle\n') throw new ActionError('Could not check guest work. VM backup did not start');
}

async function backup(id: string, requestId: string, status: 'running' | 'stopped') {
  const metadata = await backupMetadata(requestId, id, host).catch(() => { throw new ActionError('Could not get backup metadata'); });
  // The web host blocks new work while this operation is active. Verify that earlier work has finished.
  if (status === 'running') await checkBackupIdle(id);
  try {
    if (status === 'running') await stop(id);
    if (await vmStatus(id) !== 'stopped') throw new ActionError('VM did not stop');
    await uploadArchive(requestId, join(limaHome, id), metadata).catch(() => { throw new ActionError('Could not upload the VM backup'); });
  } finally {
    if (status === 'running') {
      try {
        if (await vmStatus(id) === 'stopped') await start(id);
        if (await vmStatus(id) !== 'running') throw new Error('VM did not start');
      } catch {
        throw new ActionError('Could not return the VM to its running state after backup');
      }
    }
  }
}

async function entry(path: string) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

async function duplicate(id: string, source: string, cpus: number, memory: number, disk: number) {
  if (id === source) throw new ActionError('Choose a new VM ID');
  const target = join(limaHome, id);
  const pending = join(target, '.cloud-agents-duplicate-pending');
  const completed = join(target, '.cloud-agents-duplicate-ready');
  const receipt = JSON.stringify({ id, source, cpus, memory, disk });
  const [instance, plist] = await Promise.all([entry(target), entry(linkPlist(id))]);
  if ((instance && !instance.isDirectory()) || (plist && (!plist.isFile() || !instance))) {
    throw new ActionError('Duplicate conflicts with an existing VM or tunnel');
  }
  if (instance) {
    // Do not adopt a partial Lima copy or a VM from another request.
    if (plist && (await entry(completed))?.isFile() && await readFile(completed, 'utf8') === receipt) return;
    if (!(await entry(pending))?.isFile() || await readFile(pending, 'utf8') !== receipt) {
      throw new ActionError('Duplicate conflicts with an existing VM');
    }
  } else {
    const capacity = await freshInventory();
    const vm = capacity.vms.find(vm => vm.id === source);
    if (vm?.status !== 'stopped' || !(await entry(join(limaHome, source)))?.isDirectory()) {
      throw new ActionError('Duplicate requires a stopped managed VM');
    }
    if (cpus !== vm.cpus || memory !== vm.memory || disk !== vm.disk ||
        cpus > capacity.cpus || memory > capacity.availableMemory || disk > capacity.availableDisk) {
      throw new ActionError('Check the source VM and available host resources');
    }
    const original = JSON.parse(await run('limactl', ['list', '--json', source]));
    const { config } = original;
    if (original.status !== 'Stopped' || original.cpus !== cpus || original.memory !== memory * GiB || original.disk !== disk * GiB ||
        original.vmType !== 'vz' || config?.os !== 'Linux' || !config.plain || config.mounts?.length ||
        config.additionalDisks?.length || config.blockDevices?.length || config.copyToHost?.length) {
      throw new ActionError('Duplicate requires a stopped Cloud Agents VM without external storage');
    }
    // Lima copies the disk and generates a fresh VZ machine identity on boot.
    await step('Could not clone the VM', 'limactl', 'clone', '--tty=false', '--start=false', '--ssh-port=0', source, id);
    await rememberVmRevision(id, vm.revision);
    await writeFile(pending, receipt, { mode: 0o600 });
  }
  if (!plist) {
    // On the first boot, the runner cannot start without a live tunnel.
    await step('Could not boot the duplicate for setup', 'limactl', 'start', '--tty=false', '--timeout=2m', id);
    await step('Could not set up the duplicate guest', '/bin/bash', duplicateScript, id);
    await step('Could not register the duplicate VM tunnel', '/bin/bash', enableScript, '--register-link', id);
  }
  await start(id);
  await rename(pending, completed);
}

async function restoreTarget(id: string, target: string) {
  const [instance, plist] = await Promise.all([entry(target), entry(linkPlist(id))]);
  if ((plist && !plist.isFile()) || (instance && (!instance.isDirectory() || !plist))) {
    throw new ActionError('Restore conflicts with an unmanaged VM or tunnel');
  }
  if (instance && await vmStatus(id) !== 'stopped') throw new ActionError('Restore requires a stopped managed VM');
  return { instance, plist };
}

async function restore(id: string, requestId: string) {
  const target = join(limaHome, id);
  await restoreTarget(id, target);
  await mkdir(limaHome, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(limaHome, '_cloud-agents-restore-'));
  const staged = join(stage, 'instance');
  const previous = join(stage, 'previous');
  let saved = false, installed = false, registered = false, keepStage = false;
  try {
    await mkdir(staged, { mode: 0o700 });
    await extractArchive(requestId, staged, id, host).catch(() => { throw new ActionError('Could not extract the VM backup for this host'); });
    const { instance, plist } = await restoreTarget(id, target);
    if (instance) await disableAutostart(id);
    else {
      await step('Could not disable VM automatic startup', '/bin/launchctl', 'disable', limaService(id));
      await unload(limaService(id));
    }
    await disableLink(id);
    if (instance) {
      await rename(target, previous);
      saved = true;
    }
    await rename(staged, target);
    installed = true;
    if (!plist) {
      await step('Could not register the restored VM tunnel', '/bin/bash', enableScript, '--register-link', id);
      registered = true;
    }
    if (await vmStatus(id) !== 'stopped') throw new ActionError('Restored VM is not stopped');
    await rememberVmRevision(id, 'unknown');
    await freshInventory().catch(logInventoryError);
  } catch (error) {
    try {
      if (installed) await rename(target, staged);
      if (saved) await rename(previous, target);
      if (registered) await unlink(linkPlist(id));
    } catch {
      keepStage = true;
      throw new ActionError('Could not roll back the restore. Inspect the VM and its restore directory on the Mac');
    }
    throw error;
  } finally {
    if (!keepStage) await rm(stage, { recursive: true, force: true }).catch(() => console.error('Could not clean up VM restore staging'));
  }
}

async function resize({ id, cpus, memory, disk }: Manage & Resize) {
  if (!integer(cpus, 1, 64) || !integer(memory, 1, 512) || !integer(disk, 8, 4096)) {
    throw new ActionError('Invalid CPU, memory or disk size');
  }
  const capacity = await freshInventory();
  const vm = capacity.vms.find(vm => vm.id === id);
  if (!vm) throw new ActionError('VM is not managed by Cloud Agents');
  if (vm.status !== 'stopped') throw new ActionError('Stop the VM before resizing it');
  if (disk < vm.disk) throw new ActionError('The disk cannot be reduced');
  if (cpus > Math.max(vm.cpus, capacity.cpus) || memory > Math.max(vm.memory, capacity.availableMemory) || disk - vm.disk > capacity.availableDisk) {
    throw new ActionError('Check CPU, memory and disk sizes against available host resources');
  }
  // Lima applies the configured disk growth on the next start, not during edit.
  await step('Could not resize the VM', 'limactl', 'edit', '--tty=false', '--start=false',
    '--cpus', String(cpus), '--memory', String(memory), '--disk', String(disk), id);
  return 'stopped' as const;
}

async function applyAction({ id, action, requestId }: Exclude<Manage, Resize>) {
  const status = await vmStatus(id);
  if (!status) throw new ActionError('VM is not managed by Cloud Agents');
  if (action === 'backup') {
    if (status === 'unknown') throw new ActionError('Could not read VM state');
    await backup(id, requestId, status);
    return status;
  }
  if (action === 'delete' && status !== 'stopped') throw new ActionError('Stop the VM before deleting it');
  if (status !== (action === 'start' || action === 'delete' ? 'stopped' : 'running')) throw new ActionError('VM status changed. Check its state and try again');
  if (action === 'stop') {
    await stop(id);
    return 'stopped';
  }
  if (action === 'delete') {
    await disableAutostart(id);
    await unload(linkService(id));
    await step('Could not delete the VM', 'limactl', 'delete', '--tty=false', id);
    await rememberVmRevision(id, 'unknown');
    await unlink(linkPlist(id)).catch(() => console.error('Deleted VM but could not remove its link registration'));
    return undefined;
  }
  if (action === 'restart') await step('Could not restart the VM', 'limactl', 'restart', '--tty=false', id);
  else await start(id);
  return 'running';
}

async function manage(request: Manage) {
  const { id, action, requestId } = request;
  const maintenance = action === 'update' || action === 'upgrade';
  let error: string | undefined;
  let rebooted: boolean | undefined;
  if (exclusive || (maintenance ? maintaining.has(id) || maintaining.size >= maintenanceLimit : maintaining.size > 0)) {
    await refreshInventory().catch(logInventoryError);
    error = 'Host is busy';
  } else {
    if (maintenance) maintaining.add(id);
    else exclusive = true;
    try {
      await androidWork;
      const android = await androidInventory();
      if ((action === 'delete' || action === 'restore') && android?.assigned === id) throw new ActionError('Detach Android first');
      if (action === 'attach-android' || action === 'detach-android') {
        const attach = action === 'attach-android';
        if (!android || (attach ? android.assigned || await vmStatus(id) !== 'running' : android.assigned !== id)) {
          throw new ActionError('Check the Android assignment and VM status');
        }
        await step('Could not change Android access', '/bin/bash', join(dirname(enableScript), 'android.sh'), action, id);
        await freshInventory();
      } else if (action === 'restore') await restore(id, requestId);
      else {
        let expected: Vm['status'] | undefined;
        if (maintenance) {
          if (await vmStatus(id) !== 'running') throw new ActionError('Start the managed VM before maintenance');
          if (action === 'upgrade') {
            await step('Could not refresh the VM relay', '/bin/launchctl', 'kickstart', '-k', linkService(id));
          }
          rebooted = await maintainGuest(id, action);
          expected = 'running';
        } else expected = action === 'resize' ? await resize(request) : await applyAction(request);
        const { vms } = await freshInventory().catch(() => { throw new ActionError('Could not refresh host inventory'); });
        const vm = vms.find(vm => vm.id === id);
        if (vm?.status !== expected) throw new ActionError('VM did not reach the requested state');
        if (action === 'resize' && (vm?.cpus !== request.cpus || vm?.memory !== request.memory || vm?.disk !== request.disk)) {
          throw new ActionError('VM inventory does not match the requested sizes');
        }
      }
    } catch (cause) {
      error = cause instanceof ActionError ? cause.message : 'Could not manage the VM';
      await freshInventory().catch(logInventoryError);
    } finally {
      if (maintenance) maintaining.delete(id);
      else exclusive = false;
    }
  }
  send({ type: 'managed', id, requestId, action, ok: !error, error, rebooted });
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 32 && validName.exec(value)?.[0] === value;
}

function receive(connection: WebSocket, data: unknown) {
  if (typeof data !== 'string' || data.length > 1024) return;
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return;
  }
  if (message?.type === 'deviceFrame' || message?.type === 'deviceClose' || message?.type === 'deviceGesture') {
    const { type, id, requestId, event } = message;
    if (!validId(id) || typeof requestId !== 'string' || requestId.length !== 36 || !uuid.test(requestId)) return;
    const fields = Object.keys(message).length;
    if (type === 'deviceFrame' && fields === 3) return deviceFrame(connection, id, requestId);
    const viewer = androidViewer;
    if (viewer?.connection !== connection || viewer.id !== id || viewer.requestId !== requestId) return;
    if (type === 'deviceClose' && fields === 3) closeAndroidViewer();
    if (type === 'deviceGesture' && fields === 4 && isDeviceGesture(event)) deviceGesture(viewer, event);
    return;
  }
  if (!validId(message?.id)) return;
  const { type, id, cpus, memory, disk, source, action, requestId } = message;
  const fields = Object.keys(message).length;
  if (type === 'create' && /^ca-[a-f0-9]{12}$/.test(id) &&
      (fields === 5 && source === undefined || fields === 6 && validId(source))) {
    void create(id, cpus, memory, disk, source);
  } else if (type === 'manage' && typeof requestId === 'string' && uuid.test(requestId)) {
    if (action === 'resize' && fields === 7) void manage({ id, action, requestId, cpus, memory, disk });
    else if (fields === 4 &&
        (action === 'attach-android' || action === 'detach-android' || action === 'start' || action === 'stop' || action === 'restart' || action === 'delete' || action === 'backup' || action === 'restore' || action === 'update' || action === 'upgrade')) {
      void manage({ id, action, requestId });
    }
  }
}

function connect() {
  const connection = socket = new WebSocket(`ws://127.0.0.1:4311/host/${host}`);
  connection.onopen = () => {
    if (state) send(state);
    void refreshInventory().catch(logInventoryError);
  };
  connection.onclose = () => {
    if (androidViewer?.connection === connection) closeAndroidViewer();
    setTimeout(connect, 1500);
  };
  connection.onmessage = ({ data }) => receive(connection, data);
}

connect();
setInterval(() => {
  if (socket.readyState === WebSocket.OPEN) void refreshInventory().catch(logInventoryError);
}, 10_000);
