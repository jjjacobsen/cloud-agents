import { chmodSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maintenanceLimit, revision } from '../../packages/protocol/revision.ts';
import { hostInventory, installationBackupActive, liveInventory, maintain, type Maintenance } from './provisioning.ts';
import { machineRecord, provisionJobs, settings } from './settings.ts';

let operatorBusy = false;

export function maintenanceActive() {
  return operatorBusy;
}

export function systemStatus() {
  const current = hostInventory();
  const { agents: configuredAgents, system } = settings();
  const names = new Map(configuredAgents.map(agent => [agent.id, agent.name]));
  const owners = new Map([...names.keys()].map(id => [id, machineRecord(id)?.host]));
  const ids = new Set(current.keys());
  for (const host of owners.values()) if (host) ids.add(host);
  const hosts = [...ids].sort().map(id => {
    const inventory = current.get(id)?.inventory;
    const machines = new Set(inventory?.vms.map(vm => vm.id));
    for (const [agent, owner] of owners) if (id === owner) machines.add(agent);
    const agents = [...machines].map(key => {
      const vm = inventory?.vms.find(item => item.id === key);
      return { id: key, name: names.get(key) ?? key, revision: vm?.revision ?? 'unknown', status: vm?.status ?? 'unknown' };
    });
    return { id, online: Boolean(inventory), revision: inventory?.revision ?? 'unknown', agents };
  });
  return { web: revision, hosts, system };
}

type Runner = (id: string) => string | undefined;

function connected(state: string | undefined) {
  return Boolean(state) && state !== 'offline';
}

async function waitForRunner(id: string, runner: Runner) {
  const until = Date.now() + 60_000;
  while (!connected(runner(id))) {
    if (Date.now() >= until) return false;
    await delay(1000);
  }
  return true;
}

async function maintainVm(host: string, { id, name }: { id: string; name: string }, action: Maintenance,
    runner: Runner, log: (line: string) => void) {
  const inventory = liveInventory(host);
  if (inventory?.revision !== revision) throw new Error('Host offline or incorrect revision. Check deploy.json and rerun update');
  const vm = inventory.vms.find(vm => vm.id === id);
  const current = action === 'update' && vm?.revision === revision;
  if (vm?.status === 'stopped') {
    log(`${name}: ${current ? 'current' : action === 'update' ? 'stopped, will update on start' : 'stopped, skipped'}`);
    return;
  }
  const state = runner(id);
  if (current && vm?.status === 'running' && connected(state)) {
    log(`${name}: current`);
    return;
  }
  if (state === 'running') {
    log(`${name}: busy, skipped. Rerun after work finishes`);
    return;
  }
  if (vm?.status !== 'running' || !connected(state)) throw new Error('runner unavailable, skipped');
  log(`${name}: ${action} started`);
  const rebooted = await maintain(host, id, action, () => waitForRunner(id, runner));
  log(`${name}: connected${action === 'upgrade' && rebooted ? ', rebooted' : ''}`);
}

async function maintenance(action: string, runner: Runner, log: (line: string) => void) {
  if (installationBackupActive() || [...hostInventory().values()].some(host => host.busy) || provisionJobs().some(job => ['creating', 'connecting'].includes(job.status))) {
    throw new Error('Wait for VM operations to finish');
  }
  if (action === 'check') {
    if (settings().agents.some(agent => runner(agent.id) === 'running')) throw new Error('Wait for active agents before restarting the broker');
    return;
  }
  if (action !== 'update' && action !== 'upgrade') throw new Error('Unknown operation');
  // Allow hosts and guest tunnels to reconnect after a web or host restart.
  const until = Date.now() + 35_000;
  let { hosts } = systemStatus();
  while (Date.now() < until && hosts.some(host => host.revision !== revision || !host.online ||
    host.agents.some(agent => agent.status === 'running' && !connected(runner(agent.id))))) {
    await delay(1000);
    hosts = systemStatus().hosts;
  }
  let failed = false;
  await Promise.all(hosts.map(async host => {
    if (!host.online || host.revision !== revision || revision === 'unknown') {
      log(`${host.id}: offline or incorrect revision. Check deploy.json and rerun update`);
      failed = true;
      return;
    }
    log(`${host.id}: ${host.revision.slice(0, 8)}`);
    const queue = host.agents.values();
    await Promise.all(Array.from({ length: maintenanceLimit }, async () => {
      for (const vm of queue) {
        try {
          await maintainVm(host.id, vm, action, runner, log);
        } catch (error) {
          log(`${vm.name}: ${(error as Error).message}`);
          failed = true;
        }
      }
    }));
  }));
  if (failed) throw new Error('Maintenance incomplete');
}

// Only the service account can request maintenance. No browser or HTTP control route.
export function listenOperator(runner: Runner) {
  const path = join(homedir(), '.local/state/cloud-agents-client/operator.sock');
  rmSync(path, { force: true });
  createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.once('data', async data => {
      if (operatorBusy) return socket.end('ERROR Maintenance in progress\n');
      operatorBusy = true;
      try {
        await maintenance(data.toString().trim(), runner, line => socket.write(line + '\n'));
        socket.end('OK\n');
      } catch (error) {
        socket.end(`ERROR ${(error as Error).message}\n`);
      } finally {
        operatorBusy = false;
      }
    });
  }).listen(path, () => chmodSync(path, 0o600));
}
