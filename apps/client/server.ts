import { bridgeBroker, recheckBroker } from './broker.ts';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { sampleResources } from '../../packages/protocol/resources.ts';
import { stripTypeScriptTypes } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';
import { revision } from '../../packages/protocol/revision.ts';
import { validateOptions } from '../../packages/protocol/runs.ts';
import { hasPendingAutomation, automationReply, manageAgentAutomations, startAutomations, webhook } from './automations.ts';
import type { AdminToolResult } from '../../packages/protocol/admin-tools.ts';
import { installationScheduleId, startBackupSchedules } from './backup-schedule.ts';
import { startInstallationBackup, startManualInstallationBackups } from './installation-backups.ts';
import { accessIdentity, authenticateAccess, cloudflare, publicPort } from './cloudflare.ts';
import { listenOperator } from './system.ts';
import { transfer } from './backups.ts';
import { activeViewer, openViewer, revokeViewers, viewerResponse } from './viewers.ts';
import { androidHost, hostInventory, installationVmPlan, onProvisioningChange, pendingProvisioning, registerHost, runnerProvisioned, machine, managing, memberGrantAvailable, scheduleBackup, vmBackupBlock } from './provisioning.ts';
import { agentLayout, machineRecord, managedMachines, registerAgent, settings, catalogs, slugFor, provisionJobs, updateAgentInstructions } from './settings.ts';
import type { UsageRequest, UsageResult } from '../../packages/protocol/usage.ts';
import type { McpRequest, McpResult } from '../../packages/protocol/mcp.ts';
import type { ResourceMachine, Resources, WebAppRequest, WebAppResult, FeedbackRequest, FeedbackResult, Agent, AgentLayout, AutomationThread, AuthorizationRequest, HistoryPage, ModelCatalog, RunnerConfig, ServerMessage, TerminalEvent, TerminalRequest, WorkspaceInfo, WorkspaceRequest } from '../../packages/protocol/index.ts';
import type { SkillRequest, SkillResult } from '../../packages/protocol/skills.ts';
import type { EnvironmentRequest, EnvironmentResult, Picture } from '../../packages/protocol/media.ts';
import { pictureError } from '../../packages/protocol/media.ts';
import { notifications, notify } from './notifications.ts';
import { authorizeHandoff, enqueueHandoff, handoffAccepted, hasPendingHandoff, startHandoffs } from './handoffs.ts';
import { allowed, api, fail, identify, lookupDevice, removeAgentAccess, type Device, type FeedbackSession } from './auth.ts';

function asset(name: string) {
  return readFileSync(new URL('./public/' + name, import.meta.url), 'utf8');
}

const icon = readFileSync(new URL('./public/icon.png', import.meta.url));
const appShell = asset('web-app.html');
const files = new Map([
  ['/web-app.ts', ['text/javascript', stripTypeScriptTypes(asset('web-app.ts'))]],
  ['/web-app.css', ['text/css', asset('web-app.css')]],
  ['/packages/protocol/index.ts', ['text/javascript', stripTypeScriptTypes(readFileSync(new URL('../../packages/protocol/index.ts', import.meta.url), 'utf8'))]],
  ['/manifest.webmanifest', ['application/manifest+json', asset('manifest.webmanifest')]],
  ['/sw.js', ['text/javascript', asset('sw.js')]],
  ['/notifications.ts', ['text/javascript', stripTypeScriptTypes(asset('notifications.ts'))]],
  ['/', ['text/html', asset('index.html')]],
  ['/theme.js', ['text/javascript', asset('theme.js')]],
  ['/markdown.ts', ['text/javascript', stripTypeScriptTypes(asset('markdown.ts'))]],
  ['/controls.css', ['text/css', asset('controls.css')]],
  ['/controls.ts', ['text/javascript', stripTypeScriptTypes(asset('controls.ts'))]],
  ['/feedback.ts', ['text/javascript', stripTypeScriptTypes(asset('feedback.ts'))]],
  ['/feedback-voice.ts', ['text/javascript', stripTypeScriptTypes(asset('feedback-voice.ts'))]],
  ['/feedback.css', ['text/css', asset('feedback.css')]],
  ['/viewer.ts', ['text/javascript', stripTypeScriptTypes(asset('viewer.ts'))]],
  ['/viewer.css', ['text/css', asset('viewer.css')]],
  ['/terminal.ts', ['text/javascript', stripTypeScriptTypes(asset('terminal.ts'))]],
  ['/terminal.css', ['text/css', asset('terminal.css')]],
  ['/automations.ts', ['text/javascript', stripTypeScriptTypes(asset('automations.ts'))]],
  ['/automations.css', ['text/css', asset('automations.css')]],
  ['/runs.ts', ['text/javascript', stripTypeScriptTypes(asset('runs.ts'))]],
  ['/runs.css', ['text/css', asset('runs.css')]],
  ['/scroll.ts', ['text/javascript', stripTypeScriptTypes(asset('scroll.ts'))]],
  ['/mcp.css', ['text/css', asset('mcp.css')]],
  ['/mcp.ts', ['text/javascript', stripTypeScriptTypes(asset('mcp.ts'))]],
  ['/skills.css', ['text/css', asset('skills.css')]],
  ['/skills.ts', ['text/javascript', stripTypeScriptTypes(asset('skills.ts'))]],
  ['/environment.css', ['text/css', asset('environment.css')]],
  ['/environment.ts', ['text/javascript', stripTypeScriptTypes(asset('environment.ts'))]],
  ['/images.css', ['text/css', asset('images.css')]],
  ['/packages/protocol/media.ts', ['text/javascript', stripTypeScriptTypes(readFileSync(new URL('../../packages/protocol/media.ts', import.meta.url), 'utf8'))]],
  ['/photo-choice.ts', ['text/javascript', stripTypeScriptTypes(asset('photo-choice.ts'))]],
  ['/photos.ts', ['text/javascript', stripTypeScriptTypes(asset('photos.ts'))]],
  ['/images.ts', ['text/javascript', stripTypeScriptTypes(asset('images.ts'))]],
  ['/resources.css', ['text/css', asset('resources.css')]],
  ['/resources.ts', ['text/javascript', stripTypeScriptTypes(asset('resources.ts'))]],
  ['/providers.ts', ['text/javascript', stripTypeScriptTypes(asset('providers.ts'))]],
  ['/providers.css', ['text/css', asset('providers.css')]],
  ['/people.ts', ['text/javascript', stripTypeScriptTypes(asset('people.ts'))]],
  ['/people.css', ['text/css', asset('people.css')]],
  ['/usage.css', ['text/css', asset('usage.css')]],
  ['/usage.ts', ['text/javascript', stripTypeScriptTypes(asset('usage.ts'))]],
  ['/system.css', ['text/css', asset('system.css')]],
  ['/system.ts', ['text/javascript', stripTypeScriptTypes(asset('system.ts'))]],
  ['/sidebar.ts', ['text/javascript', stripTypeScriptTypes(asset('sidebar.ts'))]],
  ['/agent-settings.css', ['text/css', asset('agent-settings.css')]],
  ['/backup-schedule.css', ['text/css', asset('backup-schedule.css')]],
  ['/backup-schedule.ts', ['text/javascript', stripTypeScriptTypes(asset('backup-schedule.ts'))]],
  ['/backups.ts', ['text/javascript', stripTypeScriptTypes(asset('backups.ts'))]],
  ['/github.ts', ['text/javascript', stripTypeScriptTypes(asset('github.ts'))]],
  ['/github.css', ['text/css', asset('github.css')]],
  ['/copy.ts', ['text/javascript', stripTypeScriptTypes(asset('copy.ts'))]],
  ['/provisioning.css', ['text/css', asset('provisioning.css')]],
  ['/provisioning.ts', ['text/javascript', stripTypeScriptTypes(asset('provisioning.ts'))]],
  ['/voice-processor.js', ['text/javascript', asset('voice-processor.js')]],
  ['/voice.css', ['text/css', asset('voice.css')]],
  ['/voice.ts', ['text/javascript', stripTypeScriptTypes(asset('voice.ts'))]],
  ['/style.css', ['text/css', asset('style.css')]],
  ['/app.ts', ['text/javascript', stripTypeScriptTypes(asset('app.ts'))]],
]);

const sockets = new WebSocketServer({ noServer: true, clientTracking: false });
const interactiveSockets = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 64 * 1024 });
const offline = JSON.stringify({ type: 'offline' } satisfies ServerMessage);
type AdminTurn = { device: string; grant: string; expires: number };
type Registration = {
  supportsThreads?: boolean; modelRequired?: boolean; queued: boolean; compacting?: boolean; submittedAt?: number;
  submitting: Set<string>; info: Agent; latest: string; runner?: WebSocket; config?: string;
  activeRun?: string; adminTurns: Map<string, AdminTurn>;
  sample?: { resources: Resources; at: number };
};
const agents = new Map<string, Registration>();
const clients = new Map<WebSocket, { device: Device; agent?: string; thread?: string }>();

let clientResources: Resources | undefined;
async function sampleClient() {
  try {
    clientResources = await sampleResources();
  } catch {
    clientResources = undefined;
    console.error('Could not sample client resources');
  }
}
void sampleClient();
setInterval(sampleClient, 10_000).unref();

function resourceStatus() {
  const machines: ResourceMachine[] = [{ kind: 'client', id: 'client', name: hostname(), resources: clientResources }];
  const hosts = hostInventory();
  const owners = new Map(managedMachines().map(vm => [vm.id, vm.host]));
  const hostIds = new Set(hosts.keys());
  for (const [id, host] of owners) if (agents.has(id)) hostIds.add(host);
  for (const id of [...hostIds].sort()) {
    machines.push({ kind: 'host', id, name: id, resources: hosts.get(id)?.inventory?.resources });
  }
  for (const { info: { id, name }, sample } of agents.values()) {
    const resources = sample && Date.now() - sample.at < 35_000 ? sample.resources : undefined;
    machines.push({ kind: 'agent', id, name, host: owners.get(id), resources });
  }
  return { machines };
}

function watchThreads(id: string) {
  const entry = agents.get(id);
  if (!entry?.supportsThreads || entry.runner?.readyState !== WebSocket.OPEN) return;
  const ids = new Set<string>();
  for (const client of clients.values()) if (client.agent === id && client.thread) ids.add(client.thread);
  entry.runner.send(JSON.stringify({ type: 'watchThreads', ids: [...ids] }));
}

// Typing is per live connection. Never send drafts or presence to a runner.
const typing = new Map<WebSocket, NodeJS.Timeout>();

function showTyping(peer: WebSocket, agent: string, device: Device) {
  const others = new Map<string, string>();
  for (const socket of typing.keys()) {
    const client = clients.get(socket);
    if (client?.agent === agent && client.thread === clients.get(peer)?.thread && client.device.id !== device.id) others.set(client.device.id, client.device.name);
  }
  peer.send(JSON.stringify({ type: 'typing', names: [...others.values()] }));
}

function setTyping(peer: WebSocket, agent: string, active: boolean) {
  const timer = typing.get(peer);
  clearTimeout(timer);
  if (active) typing.set(peer, setTimeout(() => setTyping(peer, agent, false), 6000));
  else typing.delete(peer);
  if (Boolean(timer) === active) return;
  for (const [socket, client] of clients) {
    if (client.agent === agent && socket.readyState === WebSocket.OPEN) showTyping(socket, agent, client.device);
  }
}

function publicCatalog({ provider, defaultModel, models, providers, local, imageModels, classifierModels }: ModelCatalog): ModelCatalog {
  return {
    provider, defaultModel,
    models: models.map(({ provider, id, levels, contextWindow }) => ({ provider, id, levels, contextWindow })),
    providers: providers.map(({ id, name, apiKey, oauth, connected }) => ({ id, name, apiKey, oauth, connected })),
    local: local && { baseUrl: local.baseUrl, hasKey: local.hasKey, modelId: local.modelId, contextWindow: local.contextWindow },
    imageModels: imageModels?.map(({ provider, modelId }) => ({ provider, modelId })),
    classifierModels: classifierModels?.map(({ provider, modelId }) => ({ provider, modelId })),
  };
}

const authorizations = new Map<string, { peer: WebSocket; runner: WebSocket; agent: string; device: string; check: () => boolean }>();

function closeAuthorization(id: string, code?: number, error?: string) {
  const pending = authorizations.get(id);
  if (!pending) return;
  authorizations.delete(id);
  if (pending.runner.readyState === WebSocket.OPEN) pending.runner.send(JSON.stringify({ type: 'cancelAuth', id }));
  if (error && pending.peer.readyState === WebSocket.OPEN) pending.peer.send(JSON.stringify({ status: 'error', error }));
  if (code !== undefined) pending.peer.close(code);
}

function authorize(peer: WebSocket, agent: string, device: Device, req: IncomingMessage) {
  const deny = (error: string) => {
    peer.send(JSON.stringify({ status: 'error', error }));
    peer.close(4003);
  };
  if (!allowed(device, agent)) return deny('Agent access required');
  if (managing(agent)) return deny('VM operation in progress');
  const runner = agents.get(agent)?.runner;
  if (runner?.readyState !== WebSocket.OPEN) return peer.close(4004);
  const id = randomUUID();
  let adminOnly = false;
  function check() {
    if (!authorizations.has(id) || peer.readyState !== WebSocket.OPEN) return false;
    const current = identify(req);
    if (!current || !allowed(current, agent)) closeAuthorization(id, 4003, 'Agent access required');
    else if (adminOnly && !current.admin) closeAuthorization(id, 4003, 'Admin access required');
    else if (managing(agent)) closeAuthorization(id, 4003, 'VM operation in progress');
    else if (agents.get(agent)?.runner !== runner || runner?.readyState !== WebSocket.OPEN) closeAuthorization(id, 4004);
    else return true;
    return false;
  }
  authorizations.set(id, { peer, runner, agent, device: device.id, check });
  let started = false;
  peer.on('message', data => {
    if (!check()) return;
    if (data.toString().length > 16_384) return closeAuthorization(id, 1008);
    let input;
    try {
      input = JSON.parse(data.toString());
    } catch {
      return closeAuthorization(id, 1007);
    }
    if (started) {
      if (typeof input?.promptId !== 'string' || typeof input.answer !== 'string') return closeAuthorization(id, 1008);
      runner.send(JSON.stringify({ type: 'authReply', id, promptId: input.promptId, answer: input.answer }));
      return;
    }
    let request: AuthorizationRequest;
    switch (input?.method) {
      case 'disconnect':
        adminOnly = true;
        if (!check()) return;
        if (typeof input.provider !== 'string' || input.confirmed !== true) return closeAuthorization(id, 1008);
        request = { method: 'disconnect', provider: input.provider, confirmed: true };
        break;
      case 'refresh':
      case 'local-remove':
        request = { method: input.method };
        break;
      case 'local-save': {
        const { baseUrl, modelId, key, contextWindow } = input;
        if (typeof baseUrl !== 'string' || (modelId !== undefined && typeof modelId !== 'string') ||
            (key != null && typeof key !== 'string') || (contextWindow !== undefined && typeof contextWindow !== 'number')) return closeAuthorization(id, 1008);
        request = { method: 'local-save', baseUrl, modelId, key, contextWindow };
        break;
      }
      case 'oauth':
      case 'api_key':
        if (typeof input.provider !== 'string' || (input.method === 'api_key' && typeof input.key !== 'string')) return closeAuthorization(id, 1008);
        request = { method: input.method, provider: input.provider, key: input.method === 'api_key' ? input.key : undefined };
        break;
      default:
        return closeAuthorization(id, 1008);
    }
    started = true;
    runner.send(JSON.stringify({ type: 'authorize', id, request }));
  });
  peer.on('close', () => closeAuthorization(id));
}

const terminals = new Map<string, { peer: WebSocket; runner: WebSocket; agent: string; device: string; closing?: boolean }>();
const viewerPeers = new Map<WebSocket, string>();

function closeTerminal(id: string, code?: number) {
  const terminal = terminals.get(id);
  if (!terminal) return;
  if (terminal.runner.readyState !== WebSocket.OPEN) terminals.delete(id);
  else if (!terminal.closing) {
    terminal.closing = true;
    terminal.runner.send(JSON.stringify({ type: 'terminalClose', id } satisfies TerminalRequest));
  }
  if (code !== undefined) terminal.peer.close(code);
  checkFeedback(terminal.agent);
}

function openTerminal(peer: WebSocket, agent: string, device: Device) {
  const record = machineRecord(agent);
  if (!record || record.retired) return peer.close(4003, 'Managed VM required');
  if (managing(agent) || provisionJobs().some(job => job.id === agent && ['creating', 'connecting'].includes(job.status))) {
    return peer.close(4003, 'VM operation in progress');
  }
  const runner = agents.get(agent)?.runner;
  if (runner?.readyState !== WebSocket.OPEN) return peer.close(4004, 'Agent offline');
  const id = randomUUID();
  terminals.set(id, { peer, runner, agent, device: device.id });
  peer.on('close', () => closeTerminal(id));
  peer.on('message', (data, isBinary) => {
    if (isBinary) return closeTerminal(id, 1003);
    if (terminals.has(id) && peer.readyState === WebSocket.OPEN && runner.readyState === WebSocket.OPEN) {
      runner.send(JSON.stringify({ type: 'terminalInput', id, data: data.toString() } satisfies TerminalRequest));
    }
  });
  runner.send(JSON.stringify({ type: 'terminalOpen', id } satisfies TerminalRequest));
}

type Completion = { agent: string; message?: string; thread?: string };

function sendDirectory(peer: WebSocket, device: Device, completed?: Completion, layout = agentLayout()) {
  const entries = [...agents.values()].map(({ info }) => info).filter(info => allowed(device, info.id))
    .map(info => androidHost(info.id) ? { ...info, android: true } : info);
  if (!device.admin) {
    const visible = new Set(entries.map(agent => agent.id));
    layout = layout?.flatMap<AgentLayout[number]>(item => {
      if (typeof item === 'string') return visible.has(item) ? [item] : [];
      const agents = item.agents.filter(id => visible.has(id));
      return agents.length ? [{ ...item, agents }] : [];
    });
  }
  const agent = completed && entries.find(entry => entry.id === completed.agent);
  const alert = agent && { completed: agent.name, slug: agent.slug, message: completed.message, thread: completed.thread };
  entries.sort((a, b) => a.id.localeCompare(b.id));
  const grantable = device.admin ? entries.map(agent => agent.id).filter(memberGrantAvailable) : undefined;
  peer.send(JSON.stringify({ type: 'agents', ...alert, agents: entries, layout, grantable, pending: device.admin ? pendingProvisioning() : undefined }));
}

function publishAgents(completed?: Completion) {
  for (const [peer, client] of clients) {
    if (!client.agent && peer.readyState === WebSocket.OPEN) sendDirectory(peer, client.device, completed);
  }
}

onProvisioningChange(publishAgents);

function syncSettings() {
  const data = settings();
  for (const agent of data.agents) {
    const { id, name, orchestrator, worker, image, classifier } = agent;
    const slug = slugFor(name);
    const entry: Registration = agents.get(id) ?? {
      info: { id, name, slug, status: 'offline' },
      latest: offline, queued: false, submitting: new Set(), adminTurns: new Map(),
    };
    Object.assign(entry.info, { name, slug });
    agents.set(id, entry);
    const config: RunnerConfig = {
      name, orchestrator, worker, image, classifier,
      instructions: [data.system, data.global, agent.instructions].filter(Boolean).join('\n\n'),
    };
    const payload = JSON.stringify({ type: 'configure', config });
    if (entry.runner?.readyState === WebSocket.OPEN && entry.config !== payload) {
      entry.runner.send(payload);
      entry.config = payload;
    }
  }
  publishAgents();
}

syncSettings();

function renameDevice(id: string, name: string) {
  let typingChanged = false;
  for (const [peer, client] of clients) {
    if (client.device.id !== id) continue;
    client.device.name = name;
    if (typing.has(peer)) typingChanged = true;
  }
  if (typingChanged) {
    for (const [peer, client] of clients) {
      if (client.agent && peer.readyState === WebSocket.OPEN) showTyping(peer, client.agent, client.device);
    }
  }
}

function revoke(id: string, grants?: string[]) {
  recheckBroker();
  for (const [agent, entry] of agents) {
    if (grants?.includes(agent)) continue;
    for (const [runId, turn] of entry.adminTurns) if (turn.device === id) entry.adminTurns.delete(runId);
  }
  for (const { feedback } of requests.values()) {
    if (feedback?.device === id && !grants?.includes(feedback.agent)) feedback.cancel('Agent access required');
  }
  for (const [key, pending] of authorizations) {
    if (pending.device === id && !grants?.includes(pending.agent)) {
      closeAuthorization(key, grants === undefined ? 4001 : 4003, 'Agent access required');
    }
  }
  revokeViewers(id, grants);
  for (const [key, terminal] of terminals) {
    if (terminal.device === id && !grants?.includes(terminal.agent)) {
      closeTerminal(key, grants === undefined ? 4001 : 4003);
    }
  }
  for (const [peer, client] of clients) {
    if (client.device.id !== id) continue;
    if (grants !== undefined) {
      client.device.agents = grants;
      if (!client.agent) {
        if (peer.readyState === WebSocket.OPEN) sendDirectory(peer, client.device);
        continue;
      }
      if (allowed(client.device, client.agent)) continue;
    }
    clients.delete(peer);
    peer.close(grants === undefined ? 4001 : 4003);
  }
}

function sameOrigin(req: IncomingMessage) {
  const { host, origin } = req.headers;
  if (req.socket.localPort === 4312 || req.socket.localPort === publicPort) return origin === 'https://' + host;
  return /^(localhost|127\.0\.0\.1):\d+$/.test(host!) && origin === 'http://' + host;
}

type WorkspaceResult = WorkspaceInfo | { error: string };
type Request = FeedbackRequest | { type: 'webApp'; request: WebAppRequest } | UsageRequest | { type: 'history'; before: number; tools?: number; thread?: string }
  | { type: 'threads'; automation: string } | { type: 'mcp'; request: McpRequest } | { type: 'skills'; request: SkillRequest } | { type: 'workspace'; request: WorkspaceRequest } | { type: 'environment'; request: EnvironmentRequest } | { type: 'image'; imageId: string };
type Result = FeedbackResult | WebAppResult | UsageResult | HistoryPage | McpResult | { threads: AutomationThread[] } | SkillResult | WorkspaceResult | EnvironmentResult | { picture?: Picture };
type PendingFeedback = {
  agent: string; device: string; check: () => boolean; cancel: (error: string) => void; progress: (stage: string) => void;
};
const requests = new Map<string, { runner: WebSocket; write: boolean; feedback?: PendingFeedback; finish: (value: Result) => void }>();

function checkFeedback(agent: string) {
  for (const { feedback } of requests.values()) if (feedback?.agent === agent) feedback.check();
}

function machineWorking(entry: Registration) {
  return entry.queued || entry.compacting || entry.submitting.size > 0 || (entry.runner !== undefined && (
    [...requests.values()].some(item => item.write && item.runner === entry.runner) ||
    [...authorizations.values()].some(item => item.runner === entry.runner) ||
    [...terminals.values()].some(item => item.runner === entry.runner)
  ));
}

function machineRequest(id: string, command?: Record<string, unknown>) {
  const entry = agents.get(id);
  if (entry) return machine(entry.info, Boolean(machineWorking(entry)), command);
}

function removeMachine(id: string) {
  recheckBroker();
  agents.delete(id);
  removeAgentAccess(id);
  for (const [key, pending] of authorizations) {
    if (pending.agent === id) closeAuthorization(key, 4003, 'Agent access required');
  }
  checkFeedback(id);
  for (const [key, terminal] of terminals) {
    if (terminal.agent === id) closeTerminal(key, 4003);
  }
  for (const [socket, client] of clients) {
    client.device.agents = client.device.agents.filter(agent => agent !== id);
    if (client.agent === id) socket.close(4003);
  }
  publishAgents();
}

function requestRunner(agent: string, payload: Extract<Request, { type: 'webApp' }>): Promise<WebAppResult>;
function requestRunner(agent: string, payload: FeedbackRequest, session: FeedbackSession): Promise<FeedbackResult>;
function requestRunner(agent: string, payload: UsageRequest): Promise<UsageResult | { error: string }>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'threads' }>): Promise<{ threads: AutomationThread[] } | { error: string }>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'mcp' }>): Promise<McpResult>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'history' }>): Promise<HistoryPage | { error: string }>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'skills' }>): Promise<SkillResult>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'workspace' }>): Promise<WorkspaceResult>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'environment' }>): Promise<EnvironmentResult>;
function requestRunner(agent: string, payload: Extract<Request, { type: 'image' }>): Promise<{ picture?: Picture } | { error: string }>;
function requestRunner(agent: string, payload: Request, session?: FeedbackSession): Promise<Result> {
  if (managing(agent)) return Promise.resolve({ error: 'VM operation in progress' });
  const runner = agents.get(agent)?.runner;
  if (runner?.readyState !== WebSocket.OPEN) return Promise.resolve({ error: 'Agent offline' });
  return new Promise(resolve => {
    const id = randomUUID();
    const currentViewer = () => payload.type !== 'feedback' || !session ? undefined : payload.kind === 'terminal'
      ? [...terminals.values()].find(t => t.agent === agent && t.device === session.device && !t.closing && t.peer.readyState === WebSocket.OPEN)?.peer
      : activeViewer(agent, session.device, payload.kind);
    const viewer = currentViewer();
    const viewError = 'Reconnect the live view before running directions';
    if (session && (!viewer || session.signal.aborted)) return resolve({ error: viewError });
    let cancelled = false;
    const viewClosed = () => cancel(viewError);
    const disconnected = () => cancel('Feedback request disconnected');
    const detach = () => {
      viewer?.off('close', viewClosed);
      session?.signal.removeEventListener('abort', disconnected);
    };
    function cancel(error: string) {
      if (cancelled) return;
      cancelled = true;
      detach();
      // Keep the pending write until the runner confirms it ended.
      if (requests.has(id) && runner?.readyState === WebSocket.OPEN) runner.send(JSON.stringify({ type: 'cancelFeedback', id }));
      resolve({ error });
    }
    function check() {
      if (cancelled) return false;
      if (!session!.authorized()) cancel('Agent access required');
      else if (currentViewer() !== viewer || agents.get(agent)?.runner !== runner) cancel(viewError);
      return !cancelled;
    }
    if (session && !check()) return;
    const write = payload.type === 'feedback' || 'request' in payload && payload.type !== 'webApp' && !['status', 'list'].includes(payload.request.action);
    function finish(result: Result) {
      clearTimeout(timer);
      detach();
      requests.delete(id);
      if (!session || check()) resolve(result);
    }
    const timer = setTimeout(() => {
      const error = 'Agent request timed out';
      // A write may still be running after the browser request times out.
      if (session) cancel(error);
      else if (write) resolve({ error });
      else finish({ error });
    }, payload.type === 'usage' ? 13_000 : 80_000);
    const feedback = session && { agent, device: session.device, check, cancel, progress: session.progress };
    requests.set(id, { runner, write, finish, feedback });
    viewer?.once('close', viewClosed);
    session?.signal.addEventListener('abort', disconnected, { once: true });
    runner.send(JSON.stringify({ ...payload, id }));
    feedback?.progress('Connecting to agent…');
  });
}

function serve(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; frame-ancestors 'none'; form-action 'self' https://github.com");
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (req.socket.localPort === 4310 && req.url?.startsWith('/transfer/') && !req.headers.origin) {
    void transfer(req, res).catch(() => res.destroy());
    return;
  }
  const hook = req.url?.match(/^\/hooks\/([0-9a-f-]{36})$/);
  if (hook) {
    void webhook(req, res, hook[1]).catch(() => res.writeHead(500).end());
    return;
  }
  if (req.url === '/health') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ revision }));
  if (req.url?.startsWith('/api/')) {
    const backupApi = /^\/api\/(?:backups|installation-backups|backup-schedule)(?:[/?]|$)/.test(req.url);
    if (req.method === 'POST' && !sameOrigin(req)) return backupApi
      ? fail(res, 403, 'Origin not allowed') : res.writeHead(403).end();
    if (req.url.split('?', 1)[0] === '/api/notifications') {
      const device = identify(req);
      if (!device) return res.writeHead(401).end();
      void notifications(req, res, device, id => agents.get(id)?.info).catch(() => res.writeHead(500).end());
      return;
    }
    api(req, res, identify(req), revoke, syncSettings, renameDevice, resourceStatus, machineRequest, requestRunner).catch(error => {
      console.error(error);
      if (res.headersSent) return res.end();
      if (backupApi) return fail(res, 500, 'Could not access backups');
      res.writeHead(500).end();
    });
    return;
  }
  const path = req.url!.split('?', 1)[0];
  const app = path.match(/^\/apps\/([a-z0-9-]{1,32})\/[a-z][a-z0-9-]{0,47}$/);
  if (app) {
    const device = identify(req);
    if (!device) return fail(res, 401, 'Pair this device first');
    if (!allowed(device, app[1])) return fail(res, 403, 'Agent access required');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src data:; connect-src 'self'; frame-src 'self' about:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(appShell);
  }
  if (path === '/icon.png') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(icon);
  const page = /^\/(?:c\/[^/]+|settings\/(?:devices|global|agents|instructions|automations|providers|usage|resources|hosts|backups|system|voice|notifications))\/?$/.test(path);
  const file = files.get(page ? '/' : path);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': file[0] + '; charset=utf-8' });
  res.end(file[1]);
}

listenOperator(id => machineRequest(id)?.runner);

startHandoffs(id => agents.get(id)?.info.name, (agent, job) => {
  const entry = agents.get(agent);
  if (entry?.runner?.readyState !== WebSocket.OPEN || entry.latest === offline || entry.modelRequired || managing(agent)) return false;
  entry.submitting.add(job.id);
  entry.runner.send(JSON.stringify({ type: 'submit', ...job }));
  return true;
});

startAutomations((agent, job) => {
  const entry = agents.get(agent);
  if (!entry || job.fresh && !entry.supportsThreads || entry.runner?.readyState !== WebSocket.OPEN || !['idle', 'finished'].includes(entry.info.status)
      || entry.queued || entry.submitting.size || managing(agent) || entry.modelRequired) return false;
  entry.submitting.add(job.id);
  entry.runner.send(JSON.stringify({ type: 'submit', ...job }));
  return true;
});

function runnerBackupIdle(entry: Registration) {
  // A submit acknowledgement can arrive before the updated runner view.
  return !machineWorking(entry) && performance.now() - (entry.submittedAt ?? -Infinity) >= 15_000 &&
    (entry.info.status === 'offline' ? !entry.runner : entry.runner?.readyState === WebSocket.OPEN && ['idle', 'finished'].includes(entry.info.status));
}

function backupWorkPending(id: string) {
  return hasPendingHandoff(id) || hasPendingAutomation(id);
}

function prepareInstallationBackup() {
  const viewers = new Set(viewerPeers.values());
  return installationVmPlan((id, status) => {
    const entry = agents.get(id);
    if (viewers.has(id) || (entry && !runnerBackupIdle(entry)) || (status !== 'stopped' && backupWorkPending(id))) return false;
    const runner = entry?.info.status ?? 'offline';
    return status === 'stopped' ? runner === 'offline' : status === 'running' && runner !== 'offline';
  });
}

startManualInstallationBackups(prepareInstallationBackup);
startBackupSchedules((id, rolling, begin, done) => {
  if (id === installationScheduleId) return startInstallationBackup(prepareInstallationBackup, rolling !== undefined, begin, done);
  const blocked = vmBackupBlock(id);
  if (blocked) {
    begin();
    done(blocked);
    return true;
  }
  const entry = agents.get(id);
  if (!entry || !runnerBackupIdle(entry) || [...viewerPeers.values()].includes(id) || (entry.info.status !== 'offline' && backupWorkPending(id))) return false;
  return scheduleBackup(entry.info, rolling, begin, done);
});

// A public connection must reauthenticate even when a WebSocket stays open.
function expireAccess(peer: WebSocket, expires: number) {
  let timer: NodeJS.Timeout;
  function check() {
    const remaining = expires - Date.now();
    if (remaining <= 0) return peer.terminate();
    timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
  }
  peer.once('close', () => clearTimeout(timer));
  check();
}

function watchPrivateLink(peer: WebSocket) {
  let missedPongs = 0;
  peer.on('pong', () => { missedPongs = 0; });
  const timer = setInterval(() => {
    if (peer.readyState !== WebSocket.OPEN) return;
    if (missedPongs === 2) return peer.terminate();
    missedPongs++;
    peer.ping();
  }, 30_000).unref();
  peer.once('close', () => clearInterval(timer));
}

// Only the dedicated Access listener accepts the configured public hostname.
for (const port of cloudflare ? [4310, 4312, publicPort] : [4310, 4312]) {
  const http = createServer((req, res) => {
    const deny = () => res.writeHead(403, { 'Cache-Control': 'no-store' }).end();
    if (port === publicPort) {
      void authenticateAccess(req).then(valid => valid ? serve(req, res) : deny());
      return;
    }
    if (cloudflare && req.headers.host === cloudflare.hostname) return deny();
    serve(req, res);
  });
  if (port === 4310) http.requestTimeout = 24 * 60 * 60_000;
  http.on('upgrade', async (req, socket, head) => {
    if (port === publicPort) {
      const onError = () => socket.destroy();
      socket.on('error', onError);
      const valid = await authenticateAccess(req);
      socket.off('error', onError);
      if (!valid || socket.destroyed) return socket.destroy();
    } else if (cloudflare && req.headers.host === cloudflare.hostname) return socket.destroy();
    const broker = req.url?.match(/^\/broker\/(?=[a-z0-9-]{1,32}$)([a-z0-9]+(?:-[a-z0-9]+)*)$/)?.[1];
    if (broker) {
      const machine = machineRecord(broker);
      if (port !== 4310 || req.headers.origin !== undefined || head.length || !machine || machine.retired) return socket.destroy();
      return bridgeBroker(req, socket, broker, machine.host);
    }
    const list = req.url === '/agents';
    const liveThread = req.url?.match(/^\/live\/([a-z0-9-]{1,32})\?thread=([a-f0-9-]{36})$/);
    const thread = liveThread?.[2];
    const [, route, id] = (liveThread ? '/live/' + liveThread[1] : req.url)?.match(/^\/(runner|host|live|authorize|terminal|viewer\/browser|viewer\/device)\/(?=[a-z0-9-]{1,32}$)([a-z0-9]+(?:-[a-z0-9]+)*)$/) ?? [];
    const viewer = route === 'viewer/browser' || route === 'viewer/device';
    const browser = (list || route === 'live' || route === 'authorize' || route === 'terminal' || viewer) && sameOrigin(req);
    const runner = port === 4310 && route === 'runner' && !req.headers.origin && !agents.get(id)?.runner;
    const host = port === 4310 && route === 'host' && !req.headers.origin;
    if (!browser && !runner && !host) return socket.destroy();

    const upgrades = route === 'terminal' || route === 'authorize' || viewer ? interactiveSockets : sockets;
    upgrades.handleUpgrade(req, socket, head, peer => {
      peer.on('error', () => peer.terminate());
      if (host || runner) {
        watchPrivateLink(peer);
        if (host) return registerHost(peer, id, removeMachine, syncSettings, vm => (agents.get(vm)?.latest ?? offline) !== offline);
        return machineRecord(id)?.retired ? peer.close(4003) : register(peer, id);
      }
      const device = identify(req);
      if (!device) return peer.close(4001);
      const identity = accessIdentity(req);
      if (identity) expireAccess(peer, identity.expires);
      if (route === 'authorize') return authorize(peer, id, device, req);
      if (!list && !allowed(device, id)) return peer.close(4003);
      if (viewer) {
        const record = machineRecord(id);
        if (!record || record.retired || managing(id)) return peer.close(4003, 'VM unavailable');
        const browserView = route === 'viewer/browser';
        if (!browserView && record.kind !== 'lima') return peer.close(4004, 'Android devices require a Lima host');
        const source = browserView ? agents.get(id)?.runner : androidHost(id);
        if (source?.readyState !== WebSocket.OPEN) return peer.close(4004, browserView ? 'Agent offline' : 'Android unavailable');
        viewerPeers.set(peer, id);
        peer.once('close', () => viewerPeers.delete(peer));
        openViewer(peer, id, device.id, source, browserView);
        checkFeedback(id);
        return;
      }
      if (route === 'terminal') return openTerminal(peer, id, device);
      clients.set(peer, { device, agent: id, thread });
      peer.on('close', () => {
        clients.delete(peer);
        if (thread) watchThreads(id);
      });
      if (list) return sendDirectory(peer, device);
      if (!thread) peer.send(agents.get(id)?.latest ?? offline);
      else if (agents.get(id)?.supportsThreads) watchThreads(id);
      else peer.send(offline);
      if (typing.size) showTyping(peer, id, device);
      peer.on('close', () => setTyping(peer, id, false));
      peer.on('message', data => {
        const client = clients.get(peer);
        if (!client || !allowed(client.device, id)) return;
        let request;
        try {
          request = JSON.parse(data.toString());
        } catch {
          return peer.close(1007);
        }
        if (request?.type === 'typing') return setTyping(peer, id, request.active === true);
        if (request?.type === 'control') {
          if (typeof request.id !== 'string' || !['finish', 'stop', 'cancel'].includes(request.action)) return peer.close(1008);
          const entry = agents.get(id);
          if (request.action !== 'finish') entry?.adminTurns.delete(request.id);
          const runner = entry?.runner;
          if (runner?.readyState === WebSocket.OPEN) runner.send(JSON.stringify({ type: 'control', id: request.id, action: request.action }));
          return;
        }
        if (request?.type !== 'submit') return peer.close(1008);
        setTyping(peer, id, false);
        if (thread && !agents.get(id)?.supportsThreads) return peer.send(offline);
        if (managing(id)) {
          return peer.send(JSON.stringify({ type: 'error', id: request.id, message: 'VM operation in progress' }));
        }
        const entry = agents.get(id);
        const target = entry?.runner;
        const { images, text } = request;
        if (typeof request.id !== 'string' || !/^[a-f0-9-]{36}$/.test(request.id)) return peer.close(1008);
        const invalid = images !== undefined && pictureError(images);
        if (invalid) return peer.send(JSON.stringify({ type: 'error', id: request.id, message: invalid }));
        if (!entry || target?.readyState !== WebSocket.OPEN) return peer.send(offline);
        if (typeof text === 'string' && (text.trim() || images?.length)) {
          let options;
          try {
            options = validateOptions(request.options);
          } catch (error) {
            return peer.send(JSON.stringify({ type: 'error', id: request.id, message: (error as Error).message }));
          }
          const current = lookupDevice(device.id);
          if (!current || !allowed(current, id)) return;
          let handoff;
          if (request.recipient !== undefined) {
            const recipient = agents.get(request.recipient);
            if (thread || !recipient || !authorizeHandoff(id, request.id, recipient.info.id, device.id)) {
              return peer.send(JSON.stringify({ type: 'error', id: request.id, message: 'Handoff access denied' }));
            }
            handoff = { name: recipient.info.name, step: 0 };
          }
          let adminGrant;
          if (!thread && !handoff) {
            const now = Date.now();
            for (const [runId, turn] of entry.adminTurns) if (turn.expires <= now) entry.adminTurns.delete(runId);
            const previous = entry.adminTurns.get(request.id);
            if (previous && previous.device !== device.id) {
              return peer.send(JSON.stringify({ type: 'error', id: request.id, message: 'This turn belongs to another device' }));
            }
            // Only the paired browser can mint a grant. Stay on this agent's current runner connection.
            const turn = previous ?? { device: device.id, grant: randomUUID(), expires: now + 24 * 60 * 60_000 };
            entry.adminTurns.set(request.id, turn);
            adminGrant = turn.grant;
          }
          entry.submitting.add(request.id);
          target.send(JSON.stringify({ type: 'submit', id: request.id, author: current.name, text, images, options, handoff, thread, adminGrant }));
        }
      });
    });
  });
  http.listen(port, '127.0.0.1');
}

function register(peer: WebSocket, id: string) {
  const job = provisionJobs().find(item => item.id === id);
  if (!agents.has(id)) {
    registerAgent(id, job);
    syncSettings();
  }
  const entry = agents.get(id)!;
  entry.runner = peer;
  entry.config = undefined;
  syncSettings();

  function broadcast(message: string, thread?: string | null) {
    for (const [client, target] of clients) {
      if (target.agent !== id || client.readyState !== WebSocket.OPEN) continue;
      if (thread === undefined || (target.thread ?? null) === thread) client.send(message);
    }
  }
  function setStatus(status: Agent['status'], finishedRunId?: string) {
    if (entry.info.status === status && entry.info.finishedRunId === finishedRunId) return;
    Object.assign(entry.info, { status, finishedRunId });
    publishAgents();
  }
  peer.on('message', data => {
    try {
      receive(data.toString());
    } catch {
      console.error('Invalid runner message for', id);
      peer.terminate();
    }
  });
  function receive(message: string) {
    const parsed: ServerMessage = JSON.parse(message);
    if (parsed.type === 'resources') {
      entry.sample = { resources: parsed.resources, at: Date.now() };
      return;
    }
    if (parsed.type === 'viewerFrame' || parsed.type === 'viewerExit') {
      viewerResponse(peer, parsed);
      if (parsed.type === 'viewerExit') checkFeedback(id);
      return;
    }
    if (parsed.type === 'adminTool') {
      const turn = entry.adminTurns.get(parsed.runId);
      let result: AdminToolResult = { error: 'This turn does not have active permission for this agent' };
      const device = entry.runner === peer && agents.get(id) === entry && !managing(id) &&
        turn && entry.activeRun === parsed.runId && turn.grant === parsed.grant && turn.expires > Date.now() && lookupDevice(turn.device);
      if (device && allowed(device, id)) {
        try {
          if (parsed.request?.action === 'instructions') {
            updateAgentInstructions(id, parsed.request.mode, parsed.request.instructions);
            syncSettings();
            result = { message: 'Saved this agent’s instructions. The new instructions apply on the next turn' };
          } else if (parsed.request) result = manageAgentAutomations(id, parsed.request);
        } catch (error) {
          result = { error: error instanceof Error && !('code' in error) ? error.message : 'Could not complete the tool request' };
        }
      }
      peer.send(JSON.stringify({ type: 'adminToolResult', id: parsed.id, result }));
      return;
    }
    if (parsed.type === 'handoff') {
      try {
        const error = enqueueHandoff(id, parsed.runId, parsed.text);
        peer.send(JSON.stringify({ type: 'handoffResult', id: parsed.id, error }));
      } catch {
        // No result: the runner retries the same send after a timeout.
        console.error('Could not confirm handoff enqueue');
      }
      return;
    }
    if (parsed.type === 'feedbackProgress') {
      const pending = requests.get(parsed.id);
      if (pending?.runner === peer && pending.feedback?.check()) pending.feedback.progress(parsed.progress);
      return;
    }
    if (parsed.type === 'webApp' || parsed.type === 'feedback' || parsed.type === 'usage' || parsed.type === 'threads' || parsed.type === 'mcp' || parsed.type === 'history' || parsed.type === 'skills' || parsed.type === 'workspace' || parsed.type === 'environment' || parsed.type === 'image') {
      const pending = requests.get(parsed.id);
      if (pending?.runner === peer) pending.finish(parsed.type === 'image' ? { picture: parsed.picture } : parsed.result);
      return;
    }
    if (parsed.type === 'authorization') {
      const pending = authorizations.get(parsed.id);
      if (pending?.runner !== peer || !pending.check()) return;
      const { event } = parsed;
      if (event.status === 'done' || event.status === 'error') authorizations.delete(parsed.id);
      pending.peer.send(JSON.stringify(event.status === 'done'
        ? { status: 'done', catalog: event.catalog && publicCatalog(event.catalog), message: event.message } : event));
      return;
    }
    if (parsed.type === 'terminalReady' || parsed.type === 'terminalOutput' || parsed.type === 'terminalExit') {
      const terminal = terminals.get(parsed.id);
      if (terminal?.runner !== peer) return;
      const event: TerminalEvent = parsed.type === 'terminalReady' ? { type: 'ready' }
        : parsed.type === 'terminalOutput' ? { type: 'output', data: parsed.data }
        : { type: 'exit', error: parsed.error };
      if (terminal.peer.readyState === WebSocket.OPEN) terminal.peer.send(JSON.stringify(event));
      if (parsed.type === 'terminalExit') {
        terminals.delete(parsed.id);
        terminal.peer.close();
        checkFeedback(terminal.agent);
      }
      return;
    }
    if (parsed.type === 'completion') {
      const message = typeof parsed.message === 'string' ? parsed.message.trim().slice(0, 180).toWellFormed() : undefined;
      const thread = typeof parsed.thread === 'string' ? parsed.thread : undefined;
      void notify(entry.info, parsed.id, lookupDevice, message, thread).catch(() => console.error('Could not deliver completion alert'));
      publishAgents({ agent: id, message, thread });
      return;
    }
    if (parsed.type === 'catalog') {
      catalogs.set(id, publicCatalog(parsed.catalog));
      return;
    }
    if (parsed.type === 'ack' || parsed.type === 'error') {
      if (entry.submitting.delete(parsed.id)) {
        if (parsed.type === 'ack') entry.submittedAt = performance.now();
        else entry.adminTurns.delete(parsed.id);
      }
      if (parsed.id.startsWith('handoff:')) {
        if (parsed.type === 'ack') handoffAccepted(id, parsed.id);
        return;
      }
      automationReply(parsed.id, parsed.type === 'error' ? parsed.message : undefined);
    }
    if (parsed.type === 'threadError') return broadcast(message, parsed.thread);
    if (parsed.type === 'view') {
      if (parsed.thread) return broadcast(message, parsed.thread);
      if (parsed.supportsThreads && !entry.supportsThreads) {
        entry.supportsThreads = true;
        watchThreads(id);
      }
      const activeRun = parsed.view.run?.id;
      if (entry.activeRun && entry.activeRun !== activeRun) entry.adminTurns.delete(entry.activeRun);
      entry.activeRun = activeRun;
      entry.modelRequired = parsed.view.modelRequired;
      entry.queued = parsed.view.queue.length > 0;
      entry.compacting = parsed.view.compacting;
      const receipt = parsed.view.messages.findLast(row => row.run?.ended)?.run;
      entry.latest = message;
      if (job && job.status !== 'ready') {
        runnerProvisioned(id);
        job.status = 'ready';
      }
      const finished = parsed.view.finishedRunId === undefined
        ? receipt?.status === 'finished' ? receipt.id : undefined : parsed.view.finishedRunId;
      setStatus(parsed.view.status, parsed.view.status === 'finished' && finished ? finished : undefined);
    }
    broadcast(message, parsed.type === 'view' ? null : undefined);
  }
  peer.on('close', () => {
    for (const pending of requests.values()) {
      if (pending.runner === peer) pending.finish({ error: 'Agent disconnected' });
    }
    for (const [key, pending] of authorizations) {
      if (pending.runner === peer) closeAuthorization(key, 4004);
    }
    for (const [key, terminal] of terminals) {
      if (terminal.runner === peer) closeTerminal(key, 4004);
    }
    catalogs.delete(id);
    entry.queued = false;
    entry.compacting = false;
    entry.submitting.clear();
    entry.adminTurns.clear();
    entry.activeRun = undefined;
    entry.runner = undefined;
    entry.sample = undefined;
    entry.supportsThreads = false;
    entry.latest = offline;
    setStatus('offline');
    broadcast(offline);
  });
}
