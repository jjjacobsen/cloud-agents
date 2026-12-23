import { chmodSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { revision } from '../../packages/protocol/revision.ts';
import { hostInventory, maintain } from './provisioning.ts';
import { machineRecord, provisionJobs, settings } from './settings.ts';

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
async function maintenance(action: string, runner: Runner, log: (line: string) => void) {
  if ([...hostInventory().values()].some(host => host.busy) || provisionJobs().some(job => ['creating', 'connecting'].includes(job.status))) {
    throw new Error('Wait for VM operations to finish');
  }
  if (action === 'check') return;
  if (action !== 'update' && action !== 'upgrade') throw new Error('Unknown operation');
  // Allow hosts and guest tunnels to reconnect after a web or host restart.
  const until = Date.now() + 35_000;
  let { hosts } = systemStatus();
  while (Date.now() < until && hosts.some(host => host.revision !== revision || !host.online ||
    host.agents.some(agent => agent.status === 'running' && runner(agent.id) === 'offline'))) {
    await delay(1000);
    hosts = systemStatus().hosts;
  }
  let failed = false;
  for (const host of hosts) {
    if (!host.online || host.revision !== revision || revision === 'unknown') {
      log(`${host.id}: offline or incorrect revision. Check deploy.json and rerun update`);
      failed = true;
      continue;
    }
    log(`${host.id}: ${host.revision.slice(0, 8)}`);
    for (const vm of host.agents) {
      if (action === 'update' && vm.revision === revision && (vm.status === 'stopped' || runner(vm.id) !== 'offline')) {
        log(`${vm.name}: current`);
        continue;
      }
      if (vm.status === 'stopped') {
        log(`${vm.name}: stopped, ${action === 'update' ? 'will update on start' : 'skipped'}`);
        continue;
      }
      const state = runner(vm.id);
      if (state === 'running') {
        log(`${vm.name}: busy, skipped. Rerun after work finishes`);
        continue;
      }
      if (vm.status !== 'running' || !state || state === 'offline') {
        log(`${vm.name}: runner unavailable, skipped`);
        failed = true;
        continue;
      }
      log(`${vm.name}: ${action} started`);
      try {
        const reboot = await maintain(host.id, vm.id, action);
        for (let i = 0; i < 60 && (!runner(vm.id) || runner(vm.id) === 'offline'); i++) await delay(1000);
        if (runner(vm.id) === 'offline' || !runner(vm.id)) throw new Error('Runner did not reconnect');
        log(`${vm.name}: connected${reboot ? ', reboot required' : ''}`);
      } catch (error) {
        log(`${vm.name}: ${(error as Error).message}`);
        failed = true;
      }
    }
  }
  if (failed) throw new Error('Maintenance incomplete');
}

// Only the service account can request maintenance. No browser or HTTP control route.
export function listenOperator(runner: Runner) {
  const path = join(homedir(), '.local/state/cloud-agents-client/operator.sock');
  rmSync(path, { force: true });
  let busy = false;
  createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.once('data', async data => {
      if (busy) return socket.end('ERROR Maintenance in progress\n');
      busy = true;
      try {
        await maintenance(data.toString().trim(), runner, line => socket.write(line + '\n'));
        socket.end('OK\n');
      } catch (error) {
        socket.end(`ERROR ${(error as Error).message}\n`);
      } finally {
        busy = false;
      }
    });
  }).listen(path, () => chmodSync(path, 0o600));
}
