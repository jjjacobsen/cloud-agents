import { execFile, spawn } from 'node:child_process';
import type { StatsFs } from 'node:fs';
import { readdir, statfs, unlink } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const host = process.argv[2];
if (process.argv.length !== 3 || !validName.test(host) || host.length > 32) {
  throw new Error('Expected one host ID');
}

const home = homedir();
const agents = join(home, 'Library', 'LaunchAgents');
const limaHome = resolve(process.env.LIMA_HOME || join(home, '.lima'));
const domain = `gui/${userInfo().uid}`;
const linkPrefix = 'local.cloud-agents.link.';
const createScript = fileURLToPath(new URL('./create-vm.sh', import.meta.url));
const env = { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH}` };
const exec = promisify(execFile);
const GiB = 2 ** 30;

type State = { type: 'state'; id: string; status: 'creating' | 'ready' | 'failed' };
type Vm = { id: string; arch: string; status: 'running' | 'stopped' | 'unknown'; cpus: number; memory: number; disk: number };
type Inventory = { type: 'inventory'; cpus: number; memory: number; availableMemory: number; disk: number; availableDisk: number; vms: Vm[] };
type Action = 'start' | 'stop' | 'restart' | 'delete';
type Manage = { id: string; requestId: string; action: Action };
class ActionError extends Error {}

let state: State | undefined;
let socket: WebSocket;
let busy = false;
let reading: Promise<Inventory> | undefined;

function send(message: object) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

async function run(program: string, args: string[], timeout = 5_000) {
  return (await exec(program, args, { env, timeout })).stdout;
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
  return output.trim().split('\n').filter(Boolean).map(line => {
    const { name, arch, status, cpus, memory, disk } = JSON.parse(line);
    return {
      id: name, arch: arch === 'aarch64' ? 'ARM64' : arch, status: status === 'Running' ? 'running' : status === 'Stopped' ? 'stopped' : 'unknown',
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
    type: 'inventory', cpus, memory, availableMemory: memory * free / 100,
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

async function create(id: string, cpus: unknown, memory: unknown, disk: unknown) {
  if (state?.id === id) return send(state);
  if (state?.status === 'creating') return;
  if (busy) {
    state = { type: 'state', id, status: 'failed' };
    send(state);
    return;
  }
  busy = true;
  state = { type: 'state', id, status: 'creating' };
  send(state);
  let ready = false;
  try {
    if (integer(cpus, 1, 64) && integer(memory, 1, 512) && integer(disk, 8, 4096)) {
      const capacity = await freshInventory();
      if (cpus <= capacity.cpus && memory <= capacity.availableMemory && disk <= capacity.availableDisk) {
        ready = await new Promise(resolve => {
          const child = spawn('/bin/bash', [createScript, id, String(cpus), String(memory), String(disk)], { stdio: 'ignore' });
          child.once('error', () => {}); // close also fires after a spawn error.
          child.once('close', code => resolve(code === 0));
        });
      }
    }
  } catch {
    logInventoryError();
  }
  await freshInventory().catch(logInventoryError);
  state = { type: 'state', id, status: ready ? 'ready' : 'failed' };
  busy = false;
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

async function applyAction({ id, action }: Manage) {
  const vm = (await managedVms()).find(vm => vm.id === id);
  if (!vm) throw new ActionError('VM is not managed by Cloud Agents');
  if (action === 'delete' && vm.status !== 'stopped') throw new ActionError('Stop the VM before deleting it');
  if (vm.status !== (action === 'start' || action === 'delete' ? 'stopped' : 'running')) throw new ActionError('VM status changed. Check its state and try again');

  const limaService = `${domain}/io.lima-vm.autostart.${id}`;
  const link = `${domain}/${linkPrefix}${id}`;
  const plist = join(agents, `${linkPrefix}${id}.plist`);
  if (action === 'stop') {
    await step('Could not stop the VM', 'limactl', 'stop', '--tty=false', id);
    await step('Could not disable VM automatic startup', 'limactl', 'autostart', 'disable', '--tty=false', id);
    await unload(limaService);
    // Keep the link plist as the ownership record, but do not retry SSH while stopped.
    await step('Could not disable the VM tunnel', '/bin/launchctl', 'disable', link);
    await unload(link);
  } else if (action === 'delete') {
    await step('Could not remove VM automatic startup', 'limactl', 'autostart', 'disable', '--tty=false', id);
    await unload(limaService);
    await unload(link);
    await step('Could not delete the VM', 'limactl', 'delete', '--tty=false', id);
    await unlink(plist).catch(() => console.error('Deleted VM but could not remove its link registration'));
  } else {
    if (action === 'restart') {
      await step('Could not restart the VM', 'limactl', 'restart', '--tty=false', id);
    } else {
      await step('Could not enable VM automatic startup', 'limactl', 'autostart', 'enable', '--tty=false', id);
      await step('Could not start the VM', 'limactl', 'start', '--tty=false', '--timeout=2m', id);
      await unload(link);
      await step('Could not enable the VM tunnel', '/bin/launchctl', 'enable', link);
      await step('Could not start the VM tunnel', '/bin/launchctl', 'bootstrap', domain, plist);
    }
  }
}

async function manage(request: Manage) {
  const { id, action, requestId } = request;
  let error: string | undefined;
  if (busy) {
    await refreshInventory().catch(logInventoryError);
    error = 'Host is busy';
  } else {
    busy = true;
    try {
      await applyAction(request);
    } catch (cause) {
      error = cause instanceof ActionError ? cause.message : 'Could not manage the VM';
    }
    try {
      const { vms } = await freshInventory();
      const status = vms.find(vm => vm.id === id)?.status;
      const expected = action === 'delete' ? undefined : action === 'stop' ? 'stopped' : 'running';
      if (status !== expected) error ??= 'VM did not reach the requested state';
    } catch {
      logInventoryError();
      error ??= 'Could not refresh host inventory';
    }
    busy = false;
  }
  send({ type: 'managed', id, requestId, action, ok: !error, error });
}

function receive(data: unknown) {
  if (typeof data !== 'string' || data.length > 1024) return;
  let message;
  try {
    message = JSON.parse(data);
  } catch {
    return;
  }
  if (typeof message?.id !== 'string' || message.id.length > 32 || !validName.test(message.id)) return;
  const { type, id, cpus, memory, disk, action, requestId } = message;
  if (type === 'create' && /^ca-[a-f0-9]{12}$/.test(id) && Object.keys(message).length === 5) {
    void create(id, cpus, memory, disk);
  } else if (type === 'manage' && Object.keys(message).length === 4 &&
      (action === 'start' || action === 'stop' || action === 'restart' || action === 'delete') &&
      typeof requestId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestId)) {
    void manage({ id, action, requestId });
  }
}

function connect() {
  socket = new WebSocket(`ws://127.0.0.1:4311/host/${host}`);
  socket.onopen = () => {
    if (state) send(state);
    void refreshInventory().catch(logInventoryError);
  };
  socket.onclose = () => setTimeout(connect, 1500);
  socket.onmessage = ({ data }) => receive(data);
}

connect();
setInterval(() => {
  if (socket.readyState === WebSocket.OPEN) void refreshInventory().catch(logInventoryError);
}, 10_000);
