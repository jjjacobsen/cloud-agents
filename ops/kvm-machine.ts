import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { statfs, chmod, chown, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { arch } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { KvmCreationStage } from '../packages/protocol/provisioning.ts';

export type KvmConfig = { cpus: number; memory: number; disk: number; arch: 'aarch64' | 'x86_64'; revision: string };
type Status = 'running' | 'stopped' | 'unknown';

const root = '/var/lib/cloud-agents-kvm';
const vms = join(root, 'vms');
const network = '/usr/local/lib/cloud-agents-kvm/current/ops/kvm-network.sh';
const validId = /^ca-[a-f0-9]{12}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const identityChanged = '/run/cloud-kvm-machine-id-changed';
const gateway = '10.0.2.2';
const minPort = 22000;
const maxPort = 32767;
const GiB = 2n ** 30n;
const minute = 60_000;
const exec = promisify(execFile);

function pathFor(id: string) {
  if (id.length !== 15 || !validId.test(id)) throw new Error('Invalid KVM VM ID');
  return join(vms, id);
}

function run(program: string, args: string[], timeout = 10_000, cwd?: string) {
  return exec(program, args, { timeout, cwd, killSignal: 'SIGKILL' }).then(({ stdout }) => stdout);
}

function service(action: string, id: string, timeout?: number) {
  pathFor(id);
  return run('/usr/bin/systemctl', [action, `cloud-agents-kvm@${id}.service`], timeout);
}

function image(args: string[], timeout?: number) {
  return run('/usr/bin/qemu-img', args, timeout);
}

async function stat(path: string) {
  try { return await lstat(path); } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
}

async function ownedDirectory(path: string) {
  const entry = await stat(path);
  if (!entry?.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022)) throw new Error('Expected a root-owned KVM directory');
  return entry;
}

async function ownedFile(path: string, writableDisk = false) {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.uid !== 0 || entry.nlink !== 1 || (entry.mode & (writableDisk ? 0o002 : 0o022))) {
    throw new Error('Expected a root-owned KVM file');
  }
  return entry;
}

function integer(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function checkedConfig(config: KvmConfig): KvmConfig {
  const native = arch() === 'arm64' ? 'aarch64' : arch() === 'x64' ? 'x86_64' : undefined;
  if (!config || Object.keys(config).length !== 5 || !integer(config.cpus, 1, 64) || !integer(config.memory, 1, 512) || !integer(config.disk, 8, 4096) ||
      !native || config.arch !== native || typeof config.revision !== 'string' ||
      !/^(?:unknown|[a-f0-9]{40}(?:[a-f0-9]{24})?)$/.test(config.revision)) {
    throw new Error('Invalid KVM configuration or architecture');
  }
  const { cpus, memory, disk, arch: architecture, revision } = config;
  return { cpus, memory, disk, arch: architecture, revision };
}

async function readConfig(path: string) {
  const file = join(path, 'kvm.json');
  if ((await ownedFile(file)).size > 1024) throw new Error('Invalid KVM configuration');
  return checkedConfig(JSON.parse(await readFile(file, 'utf8')));
}

export async function prepareMachineStorage() {
  await ownedDirectory(root);
  if (!await stat(vms)) await mkdir(vms, { mode: 0o711 });
  await ownedDirectory(vms);
}

export async function readMachineConfig(id: string) {
  const path = pathFor(id);
  if (!await stat(path)) return;
  await ownedDirectory(path);
  return readConfig(path);
}

async function unitStatus(id: string): Promise<Status> {
  const text = await run('/usr/bin/systemctl', ['show', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'MainPID', '-p', 'ControlPID',
    `cloud-agents-kvm@${id}.service`]);
  const properties = text.split('\n');
  if (!properties.includes('LoadState=loaded')) return 'unknown';
  if (properties.includes('ActiveState=active') && properties.some(value => /^MainPID=[1-9]\d*$/.test(value))) return 'running';
  if (properties.includes('MainPID=0') && properties.includes('ControlPID=0') &&
      (properties.includes('ActiveState=inactive') || properties.includes('ActiveState=failed'))) return 'stopped';
  return 'unknown';
}

export async function machineState(id: string): Promise<{ status: Status; isolated: boolean }> {
  let status: Status;
  try {
    if (!await readMachineConfig(id)) return { status: 'unknown', isolated: false };
    status = await unitStatus(id);
  } catch {
    return { status: 'unknown', isolated: false };
  }
  if (status !== 'running') return { status, isolated: false };
  const isolated = await run(network, ['verify', id]).then(() => true, () => false);
  return { status, isolated };
}

async function requireStopped(id: string) {
  if (await unitStatus(id) !== 'stopped') throw new Error('KVM VM must be stopped');
}

// The worker owns lifecycle operations. Do not overlap port allocation or disk changes.
let changing = false;
async function change<T>(operation: () => Promise<T>) {
  if (changing) throw new Error('KVM lifecycle operation in progress');
  changing = true;
  try { return await operation(); } finally { changing = false; }
}

async function readPort(path: string) {
  const file = join(path, 'port');
  if ((await ownedFile(file)).size !== 6) throw new Error('Invalid KVM SSH port');
  const value = await readFile(file, 'utf8');
  const port = Number(value);
  if (value !== `${port}\n` || !integer(port, minPort, maxPort)) throw new Error('Invalid KVM SSH port');
  return port;
}

async function portAvailable(port: number) {
  const server = createServer();
  return new Promise<boolean>((done, reject) => {
    server.once('error', (cause: NodeJS.ErrnoException) => cause.code === 'EADDRINUSE' ? done(false) : reject(cause));
    server.listen(port, '127.0.0.2', () => server.close(() => done(true)));
  });
}

async function allocatePort() {
  const inUse = new Set(await Promise.all((await readdir(vms, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.length === 15 && validId.test(entry.name)).map(async ({ name }) => {
      const path = pathFor(name);
      await ownedDirectory(path);
      return readPort(path);
    })));
  for (let port = minPort; port <= maxPort; port++) {
    if (!inUse.has(port) && await portAvailable(port)) return port;
  }
  throw new Error('No KVM SSH port available');
}

// Check file references before qemu-img opens an image, especially a restored image.
async function diskSize(path: string, writableDisk = false) {
  await ownedFile(path, writableDisk);
  const file = await open(path, 'r');
  const header = Buffer.alloc(104);
  try {
    if ((await file.read(header)).bytesRead !== header.length) throw new Error('Invalid qcow2 header');
  } finally {
    await file.close();
  }
  const version = header.readUInt32BE(4);
  if (header.readUInt32BE(0) !== 0x514649fb || (version !== 2 && version !== 3) ||
      header.readBigUInt64BE(8) !== 0n || header.readUInt32BE(16) !== 0 || header.readUInt32BE(32) !== 0 ||
      (version === 3 && (header.readBigUInt64BE(72) & 4n))) {
    throw new Error('Expected a standalone unencrypted qcow2 disk');
  }
  return header.readBigUInt64BE(24);
}

export async function guestOptions(id: string): Promise<string[]> {
  const path = pathFor(id);
  await ownedDirectory(path);
  const key = join(path, 'key');
  const pin = join(path, 'known_hosts');
  if ((await ownedFile(key)).mode & 0o077) throw new Error('KVM SSH key must be private to root');
  // Accept only this VM's exact ED25519 pin, not wildcards or additional known hosts entries.
  if ((await ownedFile(pin)).size > 128) throw new Error('Invalid KVM SSH host pin');
  const pinned = await readFile(pin, 'utf8');
  const publicKey = pinned.split(' ')[2];
  if (!/^[a-zA-Z0-9+/]{68}$/.test(publicKey) || pinned !== `${id} ssh-ed25519 ${publicKey} ${id}\n`) {
    throw new Error('Invalid KVM SSH host pin');
  }
  return ['-F', '/dev/null', '-S', 'none', '-T', '-a', '-x', '-p', String(await readPort(path)), '-i', key,
    '-o', 'HostName=127.0.0.2', '-b', '127.0.0.2', '-o', `HostKeyAlias=${id}`, '-o', `UserKnownHostsFile=${pin}`,
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'UpdateHostKeys=no',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
    '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'];
}

const networkConfig = `version: 2
ethernets:
  lab0:
    match:
      macaddress: '52:54:00:12:34:56'
    set-name: lab0
    optional: true
    dhcp4: false
    dhcp6: false
    accept-ra: false
    addresses: [10.0.2.15/24]
    routes:
      - to: default
        via: ${gateway}
    nameservers:
      addresses: [1.1.1.1]
`;

async function makeSeed(id: string, path: string, scratch: string, copied: boolean) {
  const key = async (file: string) => {
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', id, '-f', file]);
    return (await readFile(`${file}.pub`, 'utf8')).trim();
  };
  const loginKey = await key(join(path, 'key'));
  await rm(join(path, 'key.pub'));
  const hostFile = join(scratch, 'guest-key');
  const hostKey = await key(hostFile);
  const instance = randomUUID();
  const machine = randomBytes(16).toString('hex');
  const userData = {
    hostname: id,
    preserve_hostname: false,
    manage_etc_hosts: true,
    disable_root: true,
    ssh_pwauth: false,
    ssh_deletekeys: true,
    ssh_keys: { ed25519_private: await readFile(hostFile, 'utf8'), ed25519_public: hostKey },
    allow_public_ssh_keys: false,
    users: [{ name: 'ubuntu', groups: ['adm', 'sudo'], shell: '/bin/bash', lock_passwd: true, sudo: 'ALL=(ALL) NOPASSWD:ALL' }],
    // cloud-init runs after PID 1 reads machine-id. The worker checks the marker and cold-boots again before linking.
    bootcmd: [['sh', '-ec', `
      if [ "$(cat /etc/machine-id)" != "$1" ]; then
        touch ${identityChanged}
        file=$(mktemp /etc/.cloud-kvm-machine-id.XXXXXXXX)
        trap 'rm -f -- "$file"' EXIT
        printf '%s\\n' "$1" > "$file"
        chmod 444 "$file"
        mkdir -p /var/lib/dbus
        ln -sfnT /etc/machine-id /var/lib/dbus/machine-id
        mv -T -- "$file" /etc/machine-id
      fi
    `, '--', machine]],
    // ssh_authorized_keys appends. Replace the managed login's key on clone and restore.
    write_files: [{ path: '/home/ubuntu/.ssh/authorized_keys', owner: 'ubuntu:ubuntu', permissions: '0600', defer: true, content: `${loginKey}\n` }],
    runcmd: [['sh', '-ec', `${copied ? 'rm -f /var/lib/cloud-github/token\n' : ''}systemctl try-restart ssh.service`]],
  };
  await writeFile(join(path, 'known_hosts'), `${id} ${hostKey}\n`, { mode: 0o600 });
  await writeFile(join(path, 'instance-id'), `${instance}\n`, { mode: 0o640 });
  await writeFile(join(path, 'machine-id'), `${machine}\n`, { mode: 0o600 });
  await writeFile(join(scratch, 'user-data'), `#cloud-config\n${JSON.stringify(userData)}\n`, { mode: 0o600 });
  await writeFile(join(scratch, 'meta-data'), `instance-id: ${instance}\nlocal-hostname: ${id}\n`, { mode: 0o600 });
  await writeFile(join(scratch, 'network-config'), networkConfig, { mode: 0o600 });
  await run('/usr/bin/genisoimage', ['-quiet', '-output', join(path, 'seed.iso'), '-volid', 'cidata', '-joliet', '-rock',
    'user-data', 'meta-data', 'network-config'], 30_000, scratch);
}

async function configure(path: string, config: KvmConfig, gid: number) {
  const temp = join(path, '.kvm.json.tmp');
  await writeFile(temp, `${JSON.stringify(config)}\n`, { mode: 0o640 });
  await chown(temp, 0, gid);
  await chmod(temp, 0o640);
  await rename(temp, join(path, 'kvm.json'));
}

export async function stampMachineRevision(id: string, revision: string) {
  const config = await readMachineConfig(id);
  if (!config) throw new Error('Missing VM configuration');
  const path = pathFor(id);
  await configure(path, checkedConfig({ ...config, revision }), (await ownedFile(join(path, 'kvm.json'))).gid);
}

async function group() {
  const line = await run('/usr/bin/getent', ['group', 'cloud-kvm']);
  const gid = Number(line.split(':')[2]);
  if (!Number.isSafeInteger(gid) || gid <= 0) throw new Error('Missing cloud-kvm group');
  return gid;
}

async function install(id: string, config: KvmConfig, input: string, mode: 'base' | 'clone' | 'restore',
    report?: (stage: 'copy-disk' | 'configure-vm') => void) {
  const target = pathFor(id);
  await prepareMachineStorage();
  const existing = await stat(target);
  if (existing) {
    if (mode !== 'restore') throw new Error('KVM VM already exists');
    await ownedDirectory(target);
    await readConfig(target);
  }
  await requireStopped(id);

  const size = await diskSize(input, mode !== 'base');
  const requested = BigInt(config.disk) * GiB;
  if (!size || (mode === 'base' ? size > requested : size !== requested)) throw new Error('KVM disk does not match the requested size');
  if (mode === 'restore') {
    const space = await statfs(vms);
    if (space.bavail * space.bsize < (config.disk + 2) * Number(GiB)) throw new Error('Not enough disk space for restore');
  }
  if (mode === 'restore') await image(['check', '-f', 'qcow2', input], 20 * minute);
  const port = existing ? await readPort(target) : await allocatePort();
  const gid = await group();
  await chown(vms, 0, gid);
  await chmod(vms, 0o710);
  const work = await mkdtemp(join(vms, '.staging-'));
  const path = join(work, 'machine');
  const previous = join(work, 'previous');
  let saved = false;
  let installed = false;
  try {
    await mkdir(path, { mode: 0o700 });
    const disk = join(path, 'disk');
    report?.('copy-disk');
    await image(['convert', '-f', 'qcow2', '-O', 'qcow2', input, disk], 20 * minute);
    if (size < requested) await image(['resize', '-f', 'qcow2', disk, `${config.disk}G`], 2 * minute);
    report?.('configure-vm');
    await writeFile(join(path, 'port'), `${port}\n`, { mode: 0o640 });
    await makeSeed(id, path, work, mode !== 'base');
    await configure(path, config, gid);
    for (const [name, mode] of [['disk', 0o660], ['seed.iso', 0o640], ['port', 0o640], ['instance-id', 0o640]] as const) {
      await chown(join(path, name), 0, gid);
      await chmod(join(path, name), mode);
    }
    await chown(path, 0, gid);
    await chmod(path, 0o710);
    await service('disable', id);
    if (existing) {
      await rename(target, previous);
      saved = true;
    }
    try {
      await rename(path, target);
      installed = true;
    } catch (cause) {
      if (saved) {
        await rename(previous, target);
        saved = false;
      }
      throw cause;
    }
  } finally {
    if (!saved || installed) await rm(work, { recursive: true });
  }
}

export async function createMachine(id: string, config: KvmConfig, source: string | undefined, report: (stage: KvmCreationStage) => void): Promise<void> {
  await change(async () => {
    config = checkedConfig(config);
    if (source === undefined) return install(id, config, join(root, 'base.img'), 'base', report);
    const original = pathFor(source);
    await ownedDirectory(original);
    await readConfig(original);
    await requireStopped(source);
    await install(id, config, join(original, 'disk'), 'clone', report);
  });
}

async function bootCheck(id: string) {
  const options = await guestOptions(id);
  const path = pathFor(id);
  const instanceFile = join(path, 'instance-id');
  const machineFile = join(path, 'machine-id');
  if ((await ownedFile(instanceFile)).size !== 37 || (await ownedFile(machineFile)).size !== 33) throw new Error('Invalid KVM identity files');
  const instance = (await readFile(instanceFile, 'utf8')).trimEnd();
  const machineId = (await readFile(machineFile, 'utf8')).trimEnd();
  if (!uuid.test(instance) || !/^[a-f0-9]{32}$/.test(machineId)) throw new Error('Invalid KVM identity files');
  return async (timeout = 15_000) => {
    const text = await run('/usr/bin/ssh', [...options, '-n', '-o', 'ClearAllForwardings=yes', `ubuntu@${id}`,
      `set -e; cloud-init status --wait >/dev/null; sudo -n true;
       ip -4 route show default dev lab0 | grep -Fq 'default via ${gateway} ';
       hostname; cloud-init query instance_id; cat /etc/machine-id /proc/sys/kernel/random/boot_id;
       if [ -e ${identityChanged} ]; then echo changed; fi`], timeout);
    const [hostname, seed, machine, bootId, marker, ...extra] = text.trimEnd().split('\n');
    if (hostname !== id || seed !== instance || machine !== machineId || !uuid.test(bootId) ||
        (marker !== undefined && marker !== 'changed') || extra.length) throw new Error('KVM guest identity does not match its seed');
    return { bootId, reseeded: marker === 'changed' };
  };
}

export async function verifyGuest(id: string) {
  if (!(await machineState(id)).isolated) throw new Error('Could not verify KVM network isolation');
  const check = await bootCheck(id);
  const { bootId, reseeded } = await check();
  if (reseeded) throw new Error('KVM guest must reboot to use its new machine ID');
  return bootId;
}

async function waitForBoot(id: string, check: Awaited<ReturnType<typeof bootCheck>>) {
  const until = Date.now() + 3 * minute;
  let isolated = false;
  while (Date.now() < until) {
    const state = await machineState(id);
    if (state.status === 'stopped') throw new Error('KVM guest stopped during boot');
    isolated = state.isolated;
    const remaining = until - Date.now();
    if (isolated && remaining > 0) {
      const verified = await check(Math.min(15_000, remaining)).catch(() => undefined);
      if (verified) return verified;
    }
    await delay(1000);
  }
  throw new Error(isolated ? 'KVM guest did not complete cloud-init or accept pinned SSH' : 'KVM network isolation could not be verified');
}

export async function startMachine(id: string, report?: (stage: KvmCreationStage) => void): Promise<string> {
  return change(async () => {
    report?.('boot-vm');
    if (!await readMachineConfig(id)) throw new Error('Missing VM configuration');
    const check = await bootCheck(id);
    await requireStopped(id);
    try {
      await service('start', id, 2 * minute);
      report?.('check-guest');
      const first = await waitForBoot(id, check);
      if (!first.reseeded) return first.bootId;
      report?.('reboot-vm');
      await powerOff(id);
      await service('start', id, 2 * minute);
      const next = await waitForBoot(id, check);
      if (next.reseeded || next.bootId === first.bootId) throw new Error('Could not verify a KVM reboot after changing machine ID');
      return next.bootId;
    } catch (cause) {
      await powerOff(id);
      throw cause;
    }
  });
}

export async function enableMachine(id: string) {
  if (!(await machineState(id)).isolated) throw new Error('Could not verify KVM network isolation');
  await service('enable', id);
}

async function powerOff(id: string) {
  try { await service('disable', id); } finally {
    // The unit requests a shutdown over pinned SSH and waits for QEMU.
    await service('stop', id, 3 * minute);
  }
  await requireStopped(id);
}

export async function stopMachine(id: string): Promise<void> {
  await change(async () => {
    const path = pathFor(id);
    await ownedDirectory(path);
    await readConfig(path);
    await powerOff(id);
  });
}

export async function resizeMachine(id: string, config: KvmConfig): Promise<void> {
  await change(async () => {
    config = checkedConfig(config);
    const path = pathFor(id);
    await ownedDirectory(path);
    const current = await readConfig(path);
    await requireStopped(id);
    const disk = join(path, 'disk');
    const size = await diskSize(disk, true);
    const requested = BigInt(config.disk) * GiB;
    if (config.disk < current.disk || requested < size) throw new Error('KVM disk cannot shrink');
    const gid = await group();
    if (requested > size) await image(['resize', '-f', 'qcow2', disk, `${config.disk}G`], 2 * minute);
    await configure(path, { ...config, revision: current.revision }, gid);
  });
}

export async function deleteMachine(id: string): Promise<void> {
  await change(async () => {
    const path = pathFor(id);
    await ownedDirectory(path);
    await readConfig(path);
    await requireStopped(id);
    await service('disable', id);
    await rm(path, { recursive: true });
  });
}

export async function restoreMachine(id: string, staged: string): Promise<void> {
  await change(async () => {
    staged = resolve(staged);
    if ((await ownedDirectory(staged)).mode & 0o077) throw new Error('KVM restore staging must be private to root');
    await install(id, { ...await readConfig(staged), revision: 'unknown' }, join(staged, 'disk'), 'restore');
  });
}
