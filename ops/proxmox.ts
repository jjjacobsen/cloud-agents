import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { linuxAvailableMemory, sampleResources } from '../packages/protocol/resources.ts';
import { maintenanceLimit, revision } from '../packages/protocol/revision.ts';

const dir = '/var/lib/cloud-agents-proxmox';
const source = fileURLToPath(new URL('..', import.meta.url));
const runnerLink = join(source, 'ops/runner-link.ts');
const socketPath = '/var/lib/cloud-link/client.sock';
const validId = (value: unknown): value is string => typeof value === 'string' && value.length === 15 && /^ca-[a-f0-9]{12}$/.test(value);
const validStorage = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/i.test(value);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const GiB = 2 ** 30;
const minute = 60_000;
const exec = promisify(execFile);
const bootId = 'cat /proc/sys/kernel/random/boot_id';

class ActionError extends Error {}
type Status = 'running' | 'stopped' | 'unknown';
type Record = { id: string; vmid: number; owner: string; revision: string | null };
type Config = {
  name: string; description?: string; template?: number; scsi0: string; ide2?: string; net0: string;
  cicustom?: string; cipassword?: string; sshkeys?: string; cores: number; sockets: number; memory: number | string;
};
type Vm = { id: string; status: Status; arch: 'x86_64'; storage: string; cpus: number; memory: number; disk: number; revision: string };
type State = { type: 'state'; id: string; status: 'creating' | 'ready' | 'failed' };
type Size = { cpus: unknown; memory: unknown; disk: unknown };

async function run(program: string, args: string[], timeout = 10_000, input?: Buffer) {
  const result = exec(program, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 });
  if (input) {
    result.child.stdin!.on('error', () => {}); // The SSH exit status reports an incomplete upload.
    result.child.stdin!.end(input);
  }
  return (await result).stdout;
}

async function api<T>(path: string, ...args: string[]): Promise<T> {
  return JSON.parse(await run('/usr/bin/pvesh', ['get', path, '--output-format', 'json', ...args]));
}

function qm(args: string[], timeout?: number) {
  return run('/usr/sbin/qm', args, timeout);
}

function ipNumber(ip: string) {
  return ip.split('.').reduce((value, part) => value * 256 + Number(part), 0) >>> 0;
}

function guestSubnet(cidr: string) {
  const [ip, bits, extra] = cidr.split('/');
  const width = Number(bits);
  if (!isIPv4(ip) || !/^\d{1,2}$/.test(bits) || width < 8 || width > 30 || extra !== undefined) throw new Error('Expected a private guest IPv4 CIDR');
  const mask = (0xffffffff << (32 - width)) >>> 0;
  const first = ipNumber(ip);
  const last = (first | ~mask) >>> 0;
  if ((first & mask) >>> 0 !== first || ![['10.0.0.0', '10.255.255.255'], ['172.16.0.0', '172.31.255.255'],
    ['192.168.0.0', '192.168.255.255']].some(([start, end]) => first >= ipNumber(start) && last <= ipNumber(end))) {
    throw new Error('Expected a private guest IPv4 network address and prefix');
  }
  return (address: string) => isIPv4(address) && ipNumber(address) > first && ipNumber(address) < last;
}

const { host, node, web, template, subnet }: { host: string; node: string; web: string; template: number; subnet: string } =
  JSON.parse(await readFile(process.argv[2] === '--check' ? process.argv[3] : join(dir, 'config.json'), 'utf8'));
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(host) || host.length > 32 || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(web) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(node) || !Number.isInteger(template) || template < 100 || template > 999999999 ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision)) throw new Error('Invalid Proxmox worker registration or source revision');
const privateAddress = guestSubnet(subnet);
const endpoint = `/nodes/${node}`;
const config = (vmid: number) => api<Config>(`${endpoint}/qemu/${vmid}/config`, '--current', '1');
const registration = (id: string) => join(dir, 'vms', id);

function rootDisk({ scsi0 }: Config) {
  const storage = scsi0?.match(/^([a-z][a-z0-9_.-]*):/i)?.[1];
  const size = scsi0?.match(/(?:^|,)size=(\d+(?:\.\d+)?)([KMGT])?(?:,|$)/);
  if (!storage || !size) throw new ActionError('Expected a Proxmox-managed scsi0 disk');
  return { storage, disk: Number(size[1]) * 1024 ** (size[2] ? 'KMGT'.indexOf(size[2]) + 1 : 0) / GiB };
}

async function templateConfig() {
  const current = await config(template);
  const cloudinit = /(?:[:/])(?:vm-\d+-)?cloudinit(?:\.[a-z0-9]+)?,media=cdrom(?:,|$)/.test(current.ide2 ?? '');
  if (Number(current.template) !== 1 || !/^virtio=/i.test(current.net0) || !cloudinit || current.cicustom || current.cipassword || current.sshkeys) {
    throw new ActionError('Expected a local credential-free template with an ide2 cloud-init drive and virtio net0');
  }
  rootDisk(current);
  return current;
}

if (process.argv[2] === '--check') {
  await templateConfig();
  process.exit(0);
}

async function recordVm(id: string): Promise<Record | undefined> {
  try {
    return JSON.parse(await readFile(join(registration(id), 'vm.json'), 'utf8'));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
}

async function save(record: Record) {
  const file = join(registration(record.id), 'vm.json');
  await writeFile(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

function owns(record: Record, current: Config) {
  return record.vmid !== template && Number(current.template ?? 0) === 0 && current.name === record.id && current.description === record.owner;
}

async function owned(record: Record) {
  const current = await config(record.vmid);
  if (!owns(record, current)) throw new ActionError('VM is not managed by this Proxmox worker');
  return current;
}

function status(value: string): Status {
  return value === 'running' || value === 'stopped' ? value : 'unknown';
}

async function vmStatus(record: Record) {
  return status((await api<{ status: string }>(`${endpoint}/qemu/${record.vmid}/status/current`)).status);
}

function vmInfo(record: Record, current: Config, state: Status): Vm {
  return { id: record.id, status: state, arch: 'x86_64', revision: record.revision ?? 'unknown',
    cpus: (current.sockets ?? 1) * (current.cores ?? 1), memory: Number(String(current.memory).replace(/^current=/, '')) / 1024, ...rootDisk(current) };
}

let socket: WebSocket;
let state: State | undefined;
let exclusive = false;
let active: string | undefined;
const maintaining = new Set<string>();
const links = new Map<string, ChildProcess>();
const linking = new Map<string, Promise<void>>();

function send(message: object) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

const sshOptions = ['-S', 'none', '-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
  '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', '-o', 'StrictHostKeyChecking=yes'];
const quote = (part: string) => "'" + part.replaceAll("'", "'\\''") + "'";

function guestTarget(ip: string) {
  return `ubuntu@${ip}`;
}

function guestOptions(record: Record) {
  const path = registration(record.id);
  return ['-F', '/dev/null', ...sshOptions, '-i', join(path, 'key'), '-o', 'IdentitiesOnly=yes',
    '-o', `HostKeyAlias=${record.id}`, '-o', `UserKnownHostsFile=${join(path, 'hostkey')}`,
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'UpdateHostKeys=no'];
}

function ssh(record: Record, ip: string, command: string, timeout?: number, input?: Buffer) {
  return run('/usr/bin/ssh', [...guestOptions(record), '-o', 'ClearAllForwardings=yes', guestTarget(ip), command], timeout, input);
}

async function guestIp(record: Record) {
  const current = await owned(record);
  const mac = current.net0?.match(/^virtio=([a-f0-9:]{17})(?:,|$)/i)?.[1].toLowerCase();
  if (!mac) throw new ActionError('VM has no virtio net0');
  type Interface = { 'hardware-address': string; 'ip-addresses'?: { 'ip-address': string }[] };
  const interfaces = JSON.parse(await qm(['guest', 'cmd', String(record.vmid), 'network-get-interfaces'])) as Interface[];
  const ip = interfaces.find(device => device['hardware-address']?.toLowerCase() === mac)?.['ip-addresses']
    ?.map(entry => entry['ip-address']).find(privateAddress);
  if (!ip) throw new ActionError('Guest has no address on the configured private network');
  return ip;
}

async function retry<T>(timeout: number, error: string, attempt: () => Promise<T>): Promise<T> {
  const until = Date.now() + timeout;
  do {
    try { return await attempt(); } catch { await delay(2000); }
  } while (Date.now() < until);
  throw new ActionError(error);
}

async function pinGuest(record: Record) {
  await retry(3 * minute, 'Guest SSH host key unavailable. Check cloud-init and the QEMU guest agent', async () => {
    await owned(record);
    const result = JSON.parse(await qm(['guest', 'exec', String(record.vmid), '--', '/bin/cat', '/etc/ssh/ssh_host_ed25519_key.pub']));
    const match = result['out-data']?.match(/^ssh-ed25519 ([a-zA-Z0-9+/]{68})(?: [^\r\n]*)?\n?$/);
    if (result.exitcode !== 0 || !match) throw new Error('Invalid SSH host key');
    await writeFile(join(registration(record.id), 'hostkey'), `${record.id} ssh-ed25519 ${match[1]}\n`, { flag: 'wx', mode: 0o600 });
  });
}

function dropLink(id: string) {
  links.get(id)?.kill();
}

function ensureLink(record: Record, ip?: string) {
  if (links.has(record.id)) return;
  const pending = linking.get(record.id);
  if (pending) return pending;
  const start = (async () => {
    const address = ip ?? await guestIp(record);
    await ssh(record, address, `set -e; if [ -S ${socketPath} ]; then [ -z "$(ss -xHl src ${socketPath})" ]; unlink ${socketPath}; fi`);
    const child = spawn(process.execPath, [runnerLink, record.id, socketPath, '--relay-key', join(dir, 'broker-relay.key'), '--target', guestTarget(address),
      ...guestOptions(record), '-o', 'ExitOnForwardFailure=yes'], { stdio: 'ignore' });
    links.set(record.id, child);
    child.on('error', () => {}); // close also follows a spawn error.
    child.once('close', () => links.delete(record.id));
  })().finally(() => linking.delete(record.id));
  linking.set(record.id, start);
  return start;
}

async function ready(record: Record) {
  await retry(2 * minute, 'The runner or its scoped link did not start', async () => {
    const ip = await guestIp(record);
    await ensureLink(record, ip);
    await ssh(record, ip, `systemctl is-active --quiet cloud-runner.service && /usr/local/bin/node -e ${quote(`
      require('node:http').get({ socketPath: '${socketPath}', path: '/health' }, res => process.exit(res.statusCode === 403 ? 0 : 1))
        .on('error', () => process.exit(1));
    `)}`);
  });
}

async function inventory() {
  const [stores, entries, list, availableMemory, resources] = await Promise.all([
    api<{ storage: string; active: number; total: number; avail: number }[]>(`${endpoint}/storage`, '--enabled', '1', '--content', 'images'),
    readdir(join(dir, 'vms')),
    api<{ vmid: number; status: string }[]>(`${endpoint}/qemu`),
    linuxAvailableMemory(),
    // Telemetry shows the node's root filesystem, not the VM storage pools below.
    sampleResources().catch(() => {
      console.error('Could not sample Proxmox resources');
      return undefined;
    }),
  ]);
  const storages = stores.filter(entry => Number(entry.active) === 1 && validStorage(entry.storage))
    .map(entry => ({ id: entry.storage, disk: entry.total / GiB, availableDisk: entry.avail / GiB })).sort((a, b) => a.id.localeCompare(b.id));
  const records = await Promise.all(entries.filter(validId).map(async id => {
    const record = await recordVm(id);
    const listed = record && list.find(item => Number(item.vmid) === record.vmid);
    if (!record || !listed) return;
    // A failed ownership check must never cause an SSH connection or a VM operation.
    const current = await config(record.vmid);
    if (owns(record, current)) return { record, vm: vmInfo(record, current, status(listed.status)) };
  }));
  const vms = records.flatMap(item => item ? [item.vm] : []);
  for (const id of links.keys()) {
    if (!vms.some(vm => vm.id === id && vm.status === 'running')) dropLink(id);
  }
  for (const item of records) {
    if (item?.vm.status === 'running' && item.record.revision && active !== item.vm.id) {
      void ensureLink(item.record)?.catch(() => {}); // Retry on the next inventory poll.
    }
  }
  return { type: 'inventory', kind: 'proxmox', node, revision, cpus: availableParallelism(), memory: totalmem() / GiB,
    availableMemory: availableMemory / GiB, disk: Math.max(0, ...storages.map(store => store.disk)),
    availableDisk: Math.max(0, ...storages.map(store => store.availableDisk)), storages, vms, resources };
}

let reading: ReturnType<typeof inventory> | undefined;
function refresh() {
  return reading ??= inventory().then(result => { send(result); return result; }).finally(() => { reading = undefined; });
}

async function fresh() {
  await reading?.catch(() => {});
  return refresh();
}

function logInventoryError() {
  console.error('Could not refresh Proxmox inventory');
}

function number(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ActionError('Check CPU, memory and disk sizes against available host resources');
  }
  return value;
}

function guestScript(action: 'provision' | 'grant' | 'update' | 'upgrade') {
  return `sudo -n timeout -k 30s ${action === 'upgrade' ? '45m' : '15m'} bash -ec ${quote(`
    case "$1" in
      grant)
        file=$(mktemp /etc/sudoers.d/.cloud-agent-admin.XXXXXXXX)
        trap 'rm -f "$file"' EXIT
        echo 'agent ALL=(root) NOPASSWD: ALL' > "$file"
        chmod 440 "$file"
        visudo -cf "$file"
        mv -T "$file" /etc/sudoers.d/cloud-agent-admin
        ;;
      provision)
        umask 022
        install -d /opt/cloud-agents
        tar --no-same-owner -xf - -C /opt/cloud-agents
        bash /opt/cloud-agents/images/base/provision.sh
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

async function archive() {
  // The installed worker tree is staged without dependencies or installation data.
  return (await exec('/usr/bin/tar', ['-cf', '-', '-C', source, 'apps/runner', 'packages/protocol', 'images/base'], {
    encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
  })).stdout;
}

async function create(id: string, sizes: Size, storage: unknown, duplicate: boolean) {
  if (state?.id === id) return send(state);
  if (exclusive || maintaining.size) return send({ type: 'state', id, status: 'failed' });
  exclusive = true;
  active = id;
  state = { type: 'state', id, status: 'creating' };
  send(state);
  let done = false;
  let stage = 'validate request';
  try {
    if (duplicate) throw new ActionError('Proxmox duplication is not supported');
    const previous = await recordVm(id);
    if (previous) {
      await owned(previous);
      if (previous.revision && await vmStatus(previous) === 'running') {
        await ready(previous);
        done = true;
      }
      return;
    }
    const capacity = await fresh();
    const store = capacity.storages.find(item => item.id === storage);
    if (!validStorage(storage) || !store) throw new ActionError('Choose an active Proxmox image storage');
    const cpus = number(sizes.cpus, 1, Math.min(64, capacity.cpus));
    const memory = number(sizes.memory, 1, Math.min(512, capacity.availableMemory));
    const disk = number(sizes.disk, 8, Math.min(4096, store.availableDisk));
    if (disk < rootDisk(await templateConfig()).disk) throw new ActionError('The requested disk is smaller than the template disk');
    stage = 'clone';
    const vmid = Number(await api<string | number>('/cluster/nextid'));
    if (!Number.isInteger(vmid) || vmid < 100 || vmid > 999999999 || vmid === template) throw new Error('Invalid Proxmox VMID');
    const record: Record = { id, vmid, owner: `cloud-agents:${randomUUID()}`, revision: null };
    const path = registration(id);
    await mkdir(path, { mode: 0o700 });
    await save(record);
    await run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', id, '-f', join(path, 'key')]);
    await qm(['clone', String(template), String(vmid), '--full', '1', '--storage', storage, '--name', id, '--description', record.owner], 20 * minute);
    const vm = String(vmid);
    const current = await owned(record);
    if (rootDisk(current).storage !== storage) throw new ActionError('The clone is not on the requested storage');
    stage = 'configure clone';
    await qm(['set', vm, '--sockets', '1', '--cores', String(cpus), '--memory', String(memory * 1024), '--balloon', '0',
      '--onboot', '0', '--agent', 'enabled=1', '--ciuser', 'ubuntu', '--ciupgrade', '0', '--sshkeys', join(path, 'key.pub'), '--ipconfig0', 'ip=dhcp']);
    if (rootDisk(current).disk < disk) await qm(['disk', 'resize', vm, 'scsi0', `${disk}G`], 2 * minute);
    await qm(['start', vm], 2 * minute);
    stage = 'authenticate guest';
    await pinGuest(record);
    const ip = await retry(3 * minute, 'Guest SSH or cloud-init unavailable', async () => {
      const address = await guestIp(record);
      if ((await ssh(record, address, 'cloud-init status --wait >/dev/null && hostname && sudo -n true')).trim() !== id) {
        throw new Error('Unexpected guest hostname');
      }
      return address;
    });
    stage = 'provision guest';
    await ssh(record, ip, guestScript('provision'), 16 * minute, await archive());
    await ssh(record, ip, guestScript('grant'));
    await owned(record);
    await qm(['set', vm, '--onboot', '1']);
    await save({ ...record, revision });
    stage = 'start scoped runner link';
    await ready(record);
    done = true;
  } catch (cause) {
    console.error(`Proxmox create ${id}: ${cause instanceof ActionError ? cause.message : stage + ' failed'}`);
    dropLink(id);
  } finally {
    await fresh().catch(logInventoryError);
    state = { type: 'state', id, status: done ? 'ready' : 'failed' };
    exclusive = false;
    active = undefined;
    send(state);
  }
}

async function maintain(record: Record, action: 'update' | 'upgrade') {
  const address = await guestIp(record);
  const output = await ssh(record, address, guestScript(action), (action === 'upgrade' ? 46 : 16) * minute, await archive());
  await save({ ...record, revision });
  return action === 'upgrade' && output.split('\n').includes('reboot-required');
}

async function reboot(record: Record) {
  const before = (await ssh(record, await guestIp(record), bootId)).trim();
  if (!uuid.test(before)) throw new ActionError('Could not read the guest boot ID');
  dropLink(record.id);
  await owned(record);
  await qm(['reboot', String(record.vmid), '--timeout', '120'], 3 * minute);
  await retry(2 * minute, 'Could not verify a new guest boot', async () => {
    const after = (await ssh(record, await guestIp(record), bootId)).trim();
    if (!uuid.test(after) || after === before) throw new Error('Waiting for reboot');
  });
  await ready(record);
}

async function manage(id: string, action: string, requestId: string, sizes: Size) {
  const maintenance = action === 'update' || action === 'upgrade';
  let error: string | undefined;
  let rebooted: boolean | undefined;
  if (['backup', 'restore', 'attach-android', 'detach-android'].includes(action)) {
    error = action === 'backup' || action === 'restore' ? 'Use native Proxmox backups for this VM' : 'Android is not supported on Proxmox';
  } else if (exclusive || (maintenance ? maintaining.has(id) || maintaining.size >= maintenanceLimit : maintaining.size > 0)) {
    error = 'Host is busy';
  } else {
    if (maintenance) maintaining.add(id);
    else { exclusive = true; active = id; }
    let step = action;
    try {
      const record = await recordVm(id);
      if (!record) throw new ActionError('VM is not managed by this Proxmox worker');
      const current = await owned(record);
      const vmid = String(record.vmid);
      const stopped = ['delete', 'start', 'resize'].includes(action);
      if (await vmStatus(record) !== (stopped ? 'stopped' : 'running')) {
        throw new ActionError(stopped ? 'Stop the VM first' : 'Start the VM first');
      }
      if (action === 'delete') {
        dropLink(id);
        await qm(['destroy', vmid], 5 * minute);
        await rm(registration(id), { recursive: true });
      } else if (action === 'stop') {
        await qm(['set', vmid, '--onboot', '0']);
        await qm(['shutdown', vmid, '--timeout', '120'], 3 * minute);
      } else if (!record.revision) {
        throw new ActionError('VM setup did not complete. Clean it up on the Proxmox node');
      } else if (action === 'resize') {
        const capacity = await fresh();
        const vm = vmInfo(record, current, 'stopped');
        const available = capacity.storages.find(store => store.id === vm.storage)?.availableDisk;
        if (available === undefined) throw new ActionError('VM storage is unavailable');
        const cpus = number(sizes.cpus, 1, Math.min(64, Math.max(vm.cpus, capacity.cpus)));
        const memory = number(sizes.memory, 1, Math.min(512, Math.max(vm.memory, capacity.availableMemory)));
        const disk = number(sizes.disk, Math.max(8, vm.disk), Math.min(4096, vm.disk + available));
        await owned(record);
        if (disk > vm.disk) await qm(['disk', 'resize', vmid, 'scsi0', `${disk}G`], 2 * minute);
        await qm(['set', vmid, '--sockets', '1', '--cores', String(cpus), '--memory', String(memory * 1024)]);
      } else if (action === 'start') {
        await qm(['start', vmid], 2 * minute);
        if (record.revision !== revision) {
          step = 'update before start';
          try {
            await retry(2 * minute, 'Guest SSH unavailable', async () => ssh(record, await guestIp(record), 'true'));
            await maintain(record, 'update');
          } catch (cause) {
            await owned(record);
            await qm(['shutdown', vmid, '--timeout', '120'], 3 * minute);
            throw cause;
          }
        }
        await ready(record);
        await owned(record);
        await qm(['set', vmid, '--onboot', '1']);
      } else if (action === 'restart') {
        await reboot(record);
      } else if (action === 'update' || action === 'upgrade') {
        rebooted = await maintain(record, action);
        if (rebooted) { step = 'verify reboot'; await reboot(record); }
      }
      const now = (await fresh()).vms.find(vm => vm.id === id);
      const expected = action === 'delete' ? undefined : action === 'stop' || action === 'resize' ? 'stopped' : 'running';
      if (now?.status !== expected) throw new ActionError('VM did not reach the requested state');
      if (action === 'resize' && (now?.cpus !== sizes.cpus || now?.memory !== sizes.memory || now?.disk !== sizes.disk)) {
        throw new ActionError('VM inventory does not match the requested sizes');
      }
    } catch (cause) {
      error = cause instanceof ActionError ? cause.message : `Proxmox ${step} failed. Check the node and guest`;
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
  const { type, id, action, requestId, storage, source, cpus, memory, disk } = message;
  const fields = Object.keys(message).length;
  if (type === 'create' && (fields === 6 || fields === 7)) {
    void create(id, { cpus, memory, disk }, storage, source !== undefined);
  } else if (type === 'manage' && typeof requestId === 'string' && requestId.length === 36 && uuid.test(requestId)) {
    if (action === 'resize' && fields === 7 || fields === 4 &&
        ['start', 'stop', 'restart', 'delete', 'backup', 'restore', 'attach-android', 'detach-android', 'update', 'upgrade'].includes(action)) {
      void manage(id, action, requestId, { cpus, memory, disk });
    }
  }
}

function connect() {
  const connection = socket = new WebSocket(`ws://127.0.0.1:4311/host/${host}`);
  connection.onopen = () => {
    if (state) send(state);
    void refresh().catch(logInventoryError);
  };
  connection.onclose = () => setTimeout(connect, 1500);
  connection.onmessage = ({ data }) => receive(data);
}

function tunnel() {
  const child = spawn('/usr/bin/ssh', [...sshOptions, '-N', '-o', 'ExitOnForwardFailure=yes',
    '-L', '127.0.0.1:4311:127.0.0.1:4310', web], { stdio: 'ignore' });
  child.on('error', () => {});
  child.once('close', () => setTimeout(tunnel, 2500));
}

tunnel();
connect();
setInterval(() => { if (socket.readyState === WebSocket.OPEN) void refresh().catch(logInventoryError); }, 10_000);
