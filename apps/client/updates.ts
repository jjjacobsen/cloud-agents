import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { version } from '../../packages/protocol/version.ts';
import { machineRecord, provisionJobs, settings } from './settings.ts';
import { updateHosts } from './provisioning.ts';

const directory = join(homedir(), '.local/state/cloud-agents-client');
const journal = join(directory, 'update.json');
const result = join(directory, 'update-result');
const tag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const valid = (value: string) => typeof value === 'string' && tag.test(value);
const compare = new Intl.Collator('en', { numeric: true });
const releases = 'https://api.github.com/repos/jjjacobsen/cloud-agents/releases/latest';
type Lookup = (id: string) => object | undefined;
type Target = { id: string; ids: string[]; previous: string };
type Job = { id: string; version: string; targets: Target[]; attempted: number; phase: 'stage' | 'commit' | 'web' | 'rollback'; started: number; failure?: string };
let job: Job | undefined = existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : undefined;
let latest: string | undefined;
let checked = 0;
let checking: Promise<void> | undefined;
let error = '', message = '';

export function updating() { return Boolean(job); }

export async function checkRelease() {
  if (job) return;
  checking ??= (async () => {
    try {
      const response = await fetch(releases, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error();
      const release = await response.json();
      if (release.draft || release.prerelease || !valid(release.tag_name)) throw new Error();
      latest = release.tag_name;
      error = message = '';
    } catch {
      latest = undefined;
      error = 'Could not find a stable GitHub release';
    } finally {
      checked = Date.now();
      checking = undefined;
    }
  })();
  await checking;
}

export function updateStatus(lookup: Lookup) {
  if (!job && Date.now() - checked > 15 * 60_000) void checkRelease();
  const current = updateHosts();
  const names = new Map(settings().agents.map(agent => [agent.id, agent.name]));
  const owners = new Set(current.keys());
  let reason = '';
  for (const id of names.keys()) {
    const owner = machineRecord(id)?.host;
    if (!owner) reason = 'All agents must have a registered host';
    else owners.add(owner);
  }
  const hosts = [...owners].sort().map(id => {
    const host = current.get(id);
    const inventory = host?.inventory;
    const ids = new Set(inventory?.vms.map(vm => vm.id));
    for (const agent of names.keys()) if (machineRecord(agent)?.host === id) ids.add(agent);
    const agents = [...ids].sort().map(agent => {
      const vm = inventory?.vms.find(vm => vm.id === agent);
      const runner = (lookup(agent) as { runner?: string } | undefined)?.runner;
      const stopped = vm?.status === 'stopped' && (!runner || runner === 'offline');
      return { id: agent, name: names.get(agent) ?? agent, version: vm?.version ?? '', stopped };
    });
    if (!inventory) reason = 'Connect all hosts before updating';
    else if (host?.busy) reason ||= 'Wait for host operations to finish';
    else if (agents.some(agent => !agent.stopped)) reason ||= 'Stop all agents before updating';
    else if (![inventory.version, ...agents.map(agent => agent.version)].every(valid)) reason ||= 'Register hosts with update support first';
    return { id, version: inventory?.version ?? '', online: Boolean(inventory), agents };
  });
  if (provisionJobs().some(j => ['creating', 'connecting'].includes(j.status))) reason = 'Wait for provisioning to finish';
  const target = job?.version ?? latest;
  const versions = [version, ...hosts.flatMap(h => [h.version, ...h.agents.map(a => a.version)])];
  if (target && versions.every(v => v === target)) reason = '';
  if (target && versions.some(v => compare.compare(v, target) > 0)) reason = 'An installed version is newer than the release';
  if (checking) reason = 'Checking GitHub…';
  return { web: version, latest: target, hosts, reason: job ? '' : reason, busy: updating(), message, error };
}

function save(next: Job) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(journal + '.tmp', JSON.stringify(next), { mode: 0o600 });
  renameSync(journal + '.tmp', journal);
  job = next;
}

function finish(failure = '') {
  rmSync(journal);
  latest = job!.version;
  checked = Date.now();
  job = undefined;
  message = failure ? '' : `Updated to ${latest}`;
  error = failure;
}

async function command(target: Target, action: 'stage' | 'commit' | 'rollback') {
  const host = updateHosts().get(target.id);
  if (!host?.inventory) throw new Error(`Waiting for ${target.id} to reconnect`);
  const requestId = randomUUID();
  const socket = host.socket;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => done('Host update timed out'), (10 + 12 * target.ids.length) * 60_000);
    function done(failure?: string) {
      clearTimeout(timer);
      socket.off('message', receive).off('close', closed);
      if (failure) reject(new Error(failure));
      else resolve();
    }
    function closed() { done('Host disconnected'); }
    function receive(raw: Buffer) {
      let reply;
      try { reply = JSON.parse(raw.toString()); } catch { return; }
      if (reply.type === 'updated' && reply.requestId === requestId) done(reply.ok === true ? undefined : reply.error || 'Host update failed');
    }
    socket.on('message', receive).once('close', closed);
    socket.send(JSON.stringify({ type: 'update', jobId: job!.id, action, version: job!.version, ids: target.ids, requestId }));
  });
  const expected = action === 'commit' ? job!.version : target.previous;
  for (let i = 0; i < 60; i++) {
    const inventory = updateHosts().get(target.id)?.inventory;
    if (inventory?.version === expected && target.ids.every(id => inventory.vms.some(vm => vm.id === id && vm.status === 'stopped' && (action === 'rollback' || vm.version === job!.version)))) return;
    await delay(1_000);
  }
  throw new Error(`Health check failed on ${target.id}`);
}

async function coordinate() {
  while (job) {
    const { targets, phase } = job;
    try {
      if (phase === 'web') {
        message = 'Checking web service…';
        if (existsSync(result)) {
          if (readFileSync(result, 'utf8') !== 'success' || version !== job.version) throw new Error('Web update failed');
          finish();
        } else if (Date.now() - job.started > 15 * 60_000) throw new Error('Web update timed out');
        else await delay(1_000);
        continue;
      }
      const work = phase === 'rollback' ? targets.slice(0, job.attempted).reverse() : targets;
      for (const [index, host] of work.entries()) {
        if (phase === 'stage') save({ ...job, attempted: index + 1 });
        message = `${phase === 'rollback' ? 'Rolling back' : phase === 'stage' ? 'Preparing' : 'Activating'} ${host.id}…`;
        await command(host, phase);
      }
      if (phase === 'rollback') finish(`${job.failure}. Rolled back`);
      else if (phase === 'stage') save({ ...job, phase: 'commit' });
      else if (version === job.version) finish();
      else {
        rmSync(result, { force: true });
        save({ ...job, phase: 'web', started: Date.now() });
        await promisify(execFile)('systemd-run', ['--user', '--collect', '/bin/bash', join(import.meta.dirname, '../../ops/update-web.sh'), job.version, process.execPath]);
      }
    } catch (cause) {
      const failure = (cause as Error).message;
      if (phase !== 'rollback') save({ ...job!, phase: 'rollback', failure });
      else {
        message = `Rollback pending: ${failure}. Retrying…`;
        await delay(15_000);
      }
    }
  }
}

export function startUpdate(requested: unknown, lookup: Lookup) {
  const status = updateStatus(lookup);
  if (job || !latest || requested !== latest || status.reason) throw new Error(status.reason || 'Check for updates first');
  const targets = status.hosts.filter(h => h.version !== latest || h.agents.some(a => a.version !== latest))
    .map(h => ({ id: h.id, previous: h.version, ids: h.agents.map(a => a.id) }));
  if (!targets.length && latest === version) throw new Error('Already up to date');
  error = '';
  save({ id: randomUUID(), version: latest, targets, attempted: 0, phase: 'stage', started: Date.now() });
  void coordinate();
}

export function resumeUpdate() {
  if (!job) return;
  if (job.phase === 'stage' || job.phase === 'commit') save({ ...job, phase: 'rollback', failure: 'Update interrupted' });
  void coordinate();
}
