import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import { guestBackupSocket, handoffLimit, type ProviderEvent, type RunnerConfig, type RunnerMessage, type ServerMessage, type View } from '../../packages/protocol/index.ts';
import { pictureError } from '../../packages/protocol/media.ts';
import { sampleResources } from '../../packages/protocol/resources.ts';
import { validUsageChallenge } from '../../packages/protocol/usage.ts';
import { onBrokerChange, startBrokerLink } from './broker-link.ts';
import { refreshBrokerCatalog } from './broker-models.ts';
import { providerUsage } from './usage.ts';
import { environment } from './environment.ts';
import { readPicture } from './images.ts';
import { startGitHub } from './github.ts';
import { guestBrowser } from './browser.ts';
import { guestTerminals } from './terminal.ts';
import { webApp } from './web-apps.ts';
import { workspace } from './workspace.ts';
import { loadModelConfig, openSession } from './session.ts';
import { LocalModelsError } from './local-models.ts';
import { CredentialDisconnectError } from './models.ts';
import type { AdminToolResult } from '../../packages/protocol/admin-tools.ts';
import type { AdminSend } from './admin-tools.ts';

const { values } = parseArgs({ options: { guest: { type: 'boolean' }, agent: { type: 'string' } } });
const guest = Boolean(values.guest);
if (guest && (process.platform !== 'linux' || userInfo().username !== 'cloud-runner')) {
  throw new Error('--guest requires the Linux guest cloud-runner account');
}
const id = values.agent ?? (guest ? hostname().replace(/^lima-/, '') : 'atlas');
if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 32) throw new Error(`Invalid agent ID: ${id}`);
const state = join(homedir(), '.local/state/cloud-agents');
mkdirSync(state, { recursive: true, mode: 0o700 });
let socket: WebSocket;
let view: View;

function send(connection: WebSocket, message: ServerMessage) {
  if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
}

type HandoffResult = Extract<RunnerMessage, { type: 'handoffResult' }>;
const handoffs = new Map<string, { connection: WebSocket; resolve: (result?: HandoffResult) => void }>();
async function tryHandoff(connection: WebSocket, runId: string, text: string, signal?: AbortSignal) {
  const id = randomUUID();
  const { promise, resolve } = Promise.withResolvers<HandoffResult | undefined>();
  const timeout = AbortSignal.timeout(15_000);
  const waiting = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const retry = () => resolve(undefined);
  waiting.addEventListener('abort', retry, { once: true });
  connection.once('close', retry);
  handoffs.set(id, { connection, resolve });
  try {
    connection.send(JSON.stringify({ type: 'handoff', id, runId, text } satisfies ServerMessage), error => {
      if (error) retry();
    });
    return await promise;
  } finally {
    handoffs.delete(id);
    connection.off('close', retry);
    waiting.removeEventListener('abort', retry);
  }
}

async function sendHandoff(runId: string, text: string, signal?: AbortSignal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    if (socket?.readyState === WebSocket.OPEN) {
      const result = await tryHandoff(socket, runId, text, signal);
      signal?.throwIfAborted();
      if (result) return result.error;
    }
    // A lost confirmation leaves the same durable tool call pending, not a new message.
    if (attempt < 2) await delay(1500, undefined, { signal });
  }
  return 'No handoff confirmation from the web server';
}

const adminRequests = new Map<string, { connection: WebSocket; resolve: (result: AdminToolResult) => void }>();
const sendAdmin: AdminSend = async ({ id: runId, grant }, request, signal) => {
  signal?.throwIfAborted();
  const connection = socket;
  if (connection?.readyState !== WebSocket.OPEN) return { error: 'Web server is offline' };
  const id = randomUUID();
  const { promise, resolve } = Promise.withResolvers<AdminToolResult>();
  const unconfirmed = () => resolve({ error: 'No confirmation from the web server. The change may have applied. Do not retry blindly' });
  const timer = setTimeout(unconfirmed, 15_000);
  connection.once('close', unconfirmed);
  signal?.addEventListener('abort', unconfirmed, { once: true });
  adminRequests.set(id, { connection, resolve });
  try {
    connection.send(JSON.stringify({ type: 'adminTool', id, runId, grant, request } satisfies ServerMessage), error => {
      if (error) unconfirmed();
    });
    return await promise;
  } finally {
    adminRequests.delete(id);
    clearTimeout(timer);
    connection.off('close', unconfirmed);
    signal?.removeEventListener('abort', unconfirmed);
  }
};

let model = await loadModelConfig();
const configPath = join(state, `${id}-profile.json`);
const initialConfig: RunnerConfig = existsSync(configPath)
  ? JSON.parse(readFileSync(configPath, 'utf8'))
  : { name: id, instructions: '' };
async function start(config: RunnerConfig) {
  const selected = model ?? (config.orchestrator?.provider
    ? { provider: config.orchestrator.provider, modelId: config.orchestrator.modelId } : undefined);
  const database = join(state, guest || selected ? `${id}-real.sqlite` : `${id}.sqlite`);
  const started = await openSession(database, (next, thread) => {
    if (!thread) view = next;
    if (socket) send(socket, { type: 'view', view: next, thread, supportsThreads: true });
  }, selected, guest, config, runId => {
    // Bind the alert to the connection that saw the settlement, not a later reconnect.
    const connection = socket;
    if (connection?.readyState === WebSocket.OPEN) return (message, thread) => send(connection, { type: 'completion', id: runId, message, thread });
  }, sendAdmin, sendHandoff, (thread, message) => send(socket, { type: 'threadError', thread, message }));
  model = selected;
  return started;
}
let session: Awaited<ReturnType<typeof openSession>>;
let startingReal: Promise<void> | undefined;
if (guest) {
  onBrokerChange(online => {
    function sync() {
      if (!session) return;
      session.syncBroker();
      if (socket) send(socket, { type: 'catalog', catalog: session.catalog });
    }
    if (online) void refreshBrokerCatalog(AbortSignal.timeout(15_000)).then(sync, () => {});
    else sync();
  });
  startBrokerLink(id);
  startGitHub();
}
session = await start(initialConfig);
if (guest) session.syncBroker();
let managingWorkspace = false;
let cloning = false;
let localChange: Promise<string | undefined> | undefined;
let disconnecting = false;
let submitting = 0;
let reviewing: { id: string; controller: AbortController } | undefined;

// A web link can close while a workspace request or terminal cleanup is in progress.
let guestRequests = 0;
let interactive = 0;
const backupStatus = guest ? createServer(peer => {
  peer.on('error', () => {}); // The host can disconnect before reading the reply.
  const busy = guestRequests > 0 || interactive > 0 || view.queue.length > 0 || view.compacting ||
    (view.status !== 'idle' && view.status !== 'finished');
  peer.end(busy ? 'busy\n' : 'idle\n');
}) : undefined;
if (backupStatus) {
  if (existsSync(guestBackupSocket)) unlinkSync(guestBackupSocket);
  backupStatus.listen(guestBackupSocket);
}

function connect() {
  const endpoint = guest ? 'ws+unix:///var/lib/cloud-link/client.sock:' : 'ws://127.0.0.1:4311';
  const connection = new WebSocket(`${endpoint}/runner/${id}`);
  connection.onerror = event => console.error(event.message);
  socket = connection;
  connection.onopen = () => {
    send(connection, { type: 'catalog', catalog: session.catalog });
    send(connection, { type: 'view', view, supportsThreads: true });
    let sampling = false;
    async function reportResources() {
      if (sampling || connection.readyState !== WebSocket.OPEN) return;
      sampling = true;
      try {
        send(connection, { type: 'resources', resources: await sampleResources() });
      } catch {
        console.error('Could not sample runner resources');
      } finally {
        sampling = false;
      }
    }
    void reportResources();
    const timer = setInterval(reportResources, 10_000);
    connection.once('close', () => clearInterval(timer));
  };
  const logins = new Map<string, { controller: AbortController; replies: Map<string, (answer: string) => void> }>();
  const viewers = new Set<string>();
  const browser = guestBrowser(message => {
    if (message.type === 'viewerExit' && viewers.delete(message.id)) interactive--;
    send(connection, message);
  });
  connection.once('close', browser.closeAll);
  async function updateGit() {
    if (connection.readyState !== WebSocket.OPEN || cloning) return;
    try { await session.refreshGit(); }
    catch { console.error('Could not refresh Git status'); }
  }
  const shells = new Set<string>();
  const terminals = guestTerminals(message => {
    send(connection, message);
    if (message.type === 'terminalExit') {
      if (shells.delete(message.id)) interactive--;
      void updateGit();
    }
  });
  if (guest) {
    let polling = false;
    const timer = setInterval(async () => {
      if (polling || (view.status !== 'running' && !terminals.active)) return;
      polling = true;
      await updateGit();
      polling = false;
    }, 3000);
    connection.once('close', () => clearInterval(timer));
  }
  connection.once('close', terminals.closeAll);
  connection.onclose = () => {
    reviewing?.controller.abort();
    void session.watchThreads([]);
    for (const { controller } of logins.values()) controller.abort();
    setTimeout(connect, 1500);
  };
  connection.onmessage = async event => {
    const message: RunnerMessage = JSON.parse(event.data.toString());
    if (!guest) return receive(message);
    guestRequests++;
    try {
      await receive(message);
    } finally {
      guestRequests--;
    }
  };
  async function receive(message: RunnerMessage) {
    if (message.type === 'viewerOpen') {
      if (!guest) return send(connection, { type: 'viewerExit', id: message.id, error: 'Browser requires an agent VM' });
      if (!viewers.has(message.id)) interactive++;
      viewers.add(message.id);
      return browser.open(message.id);
    }
    if (message.type === 'viewerInput') return browser.input(message.id, message.event);
    if (message.type === 'viewerClose') return browser.close(message.id);
    if (message.type === 'terminalOpen' || message.type === 'terminalInput' || message.type === 'terminalClose') {
      const { id } = message;
      if (typeof id !== 'string') return;
      if (!guest) {
        if (message.type === 'terminalOpen') {
          send(connection, { type: 'terminalExit', id, error: 'Authentication terminal requires an agent VM' });
        }
        return;
      }
      if (message.type === 'terminalOpen') {
        if (!shells.has(id)) interactive++;
        shells.add(id);
        return terminals.open(id);
      }
      if (message.type === 'terminalClose') return terminals.close(id);
      if (typeof message.data === 'string') terminals.input(id, message.data);
      return;
    }
    if (message.type === 'handoffResult') {
      const request = handoffs.get(message.id);
      if (request?.connection === connection) request.resolve(message);
      return;
    }
    if (message.type === 'adminToolResult') {
      const request = adminRequests.get(message.id);
      if (request?.connection === connection) request.resolve(message.result);
      return;
    }
    if (message.type === 'watchThreads') return session.watchThreads(message.ids);
    if (message.type === 'threads') {
      const { id, automation } = message;
      try {
        const threads = await session.threads(automation);
        send(connection, { type: 'threads', id, result: { threads } });
      } catch {
        send(connection, { type: 'threads', id, result: { error: 'Could not load automation history' } });
      }
      return;
    }
    if (message.type === 'cancelFeedback') {
      if (reviewing?.id === message.id) reviewing.controller.abort();
      return;
    }
    if (message.type === 'feedback') {
      const { id } = message;
      if (!guest || reviewing || submitting || localChange || cloning || view.modelRequired || view.compacting || view.queue.length || view.status === 'running') {
        return send(connection, { type: 'feedback', id, result: { error: 'Feedback requires an idle VM with a model selected' } });
      }
      const controller = new AbortController();
      reviewing = { id, controller };
      try {
        const result = await session.feedback(message, controller.signal, view.messages,
          progress => send(connection, { type: 'feedbackProgress', id, progress }));
        send(connection, { type: 'feedback', id, result });
      } finally {
        reviewing = undefined;
      }
      return;
    }
    if (message.type === 'usage') {
      const { id, challenge } = message;
      const result = validUsageChallenge(challenge) ? await providerUsage(challenge) : { error: 'Invalid usage challenge' };
      return send(connection, { type: 'usage', id, result });
    }
    if (message.type === 'mcp') {
      const result = session.mcp ? await session.mcp.manage(message.request) : { error: 'MCP requires an agent VM' };
      return send(connection, { type: 'mcp', id: message.id, result });
    }
    if (message.type === 'webApp') {
      const { id, request } = message;
      if (typeof id !== 'string') return;
      const result = guest ? await webApp(request) : { error: 'Web apps require an agent VM' };
      return send(connection, { type: 'webApp', id, result });
    }
    if (message.type === 'skills') {
      const result = await session.skills(message.request);
      return send(connection, { type: 'skills', id: message.id, result });
    }
    if (message.type === 'environment') {
      const result = guest ? environment(message.request) : { error: 'Environment variables require an agent VM' };
      return send(connection, { type: 'environment', id: message.id, result });
    }
    if (message.type === 'history') {
      const { id, before, tools } = message;
      if (typeof id !== 'string') return;
      if (!Number.isSafeInteger(before) || before < 1 || tools !== undefined && (!Number.isSafeInteger(tools) || tools < 1 || tools >= before)) {
        return send(connection, { type: 'history', id, result: { error: 'Invalid history cursor' } });
      }
      try {
        const page = await session.history(before, tools, message.thread);
        send(connection, { type: 'history', id, result: page });
      } catch {
        send(connection, { type: 'history', id, result: { error: 'Could not load history' } });
      }
      return;
    }
    if (message.type === 'image') {
      // The guest has its own image store, including images outside the live window.
      const allowed = guest || view.messages.some(entry => entry.images?.some(ref => ref.id === message.imageId));
      const picture = allowed ? readPicture(message.imageId) : undefined;
      return send(connection, { type: 'image', id: message.id, picture });
    }
    if (message.type === 'workspace') {
      const { id, request } = message;
      const changesFiles = request.action === 'clone' || request.action === 'archive';
      if (!guest || managingWorkspace || (changesFiles && (view.status === 'running' || view.queue.length))) {
        const error = !guest ? 'Workspace setup requires an agent VM' : 'Workspace is busy. Try again when the agent is idle';
        return send(connection, { type: 'workspace', id, result: { error } });
      }
      managingWorkspace = true;
      cloning = changesFiles;
      try {
        const result = await workspace(request);
        if (cloning) await session.refreshGit(result.repositories.map(repo => repo.name));
        send(connection, { type: 'workspace', id, result });
      } catch (error) {
        send(connection, { type: 'workspace', id, result: { error: (error as Error).message } });
      } finally {
        managingWorkspace = cloning = false;
      }
      return;
    }
    if (message.type === 'cancelAuth') {
      logins.get(message.id)?.controller.abort();
      return;
    }
    if (message.type === 'authReply') {
      if (typeof message.answer === 'string') logins.get(message.id)?.replies.get(message.promptId)?.(message.answer);
      return;
    }
    if (message.type === 'authorize') {
      const { id, request } = message;
      if (logins.has(id)) return;
      const disconnect = request.method === 'disconnect';
      if (disconnect && (!guest || logins.size || startingReal || localChange || submitting || reviewing || managingWorkspace || interactive ||
          view.queue.length || view.compacting || (view.status !== 'idle' && view.status !== 'finished'))) {
        return send(connection, { type: 'authorization', id, event: { status: 'error', error: 'Wait for the VM to be idle before disconnecting' } });
      }
      const controller = new AbortController();
      const replies = new Map<string, (answer: string) => void>();
      logins.set(id, { controller, replies });
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(960_000)]);
      const notify = (event: ProviderEvent) => send(connection, { type: 'authorization', id, event });
      const local = request.method === 'local-save' || request.method === 'local-remove';
      let changes: Promise<string | undefined> | undefined;
      try {
        if (disconnecting || local && (startingReal || localChange || submitting || reviewing)) {
          throw new LocalModelsError('The agent is busy. Try again shortly');
        }
        const operation = session.authorize(request, {
          signal,
          notify,
          async prompt(prompt, promptSignal) {
            const waiting = promptSignal ? AbortSignal.any([signal, promptSignal]) : signal;
            waiting.throwIfAborted();
            const promptId = randomUUID();
            const { promise, resolve, reject } = Promise.withResolvers<string>();
            const abort = () => reject(waiting.reason);
            waiting.addEventListener('abort', abort, { once: true });
            replies.set(promptId, resolve);
            try {
              notify({ status: 'prompt', promptId, prompt });
              return await promise;
            } finally {
              waiting.removeEventListener('abort', abort);
              replies.delete(promptId);
              notify({ status: 'dismiss', promptId });
            }
          },
        });
        if (local || disconnect) localChange = changes = operation;
        if (disconnect) disconnecting = true;
        const detail = await operation;
        send(connection, { type: 'catalog', catalog: session.catalog });
        signal.throwIfAborted();
        notify({ status: 'done', catalog: session.catalog, message: detail });
      } catch (error) {
        notify({ status: 'error', error: disconnect
          ? error instanceof CredentialDisconnectError ? error.message : 'Could not delete the saved VM-local credential'
          : error instanceof LocalModelsError ? error.message : local
          ? 'Could not change the local endpoint'
          : request.method === 'refresh' ? 'Could not refresh models' : 'Provider sign-in failed. Check your credentials and try again' });
      } finally {
        if (changes) localChange = undefined;
        if (disconnect) disconnecting = false;
        controller.abort();
        logins.delete(id);
      }
      return;
    }
    if (message.type === 'configure') {
      try {
        const config = message.config;
        if (!guest && !model && config.orchestrator?.provider) {
          startingReal ??= (async () => {
            await localChange?.catch(() => {});
            const demo = session;
            session = await start(config);
            send(connection, { type: 'catalog', catalog: session.catalog });
            await demo.close();
          })().finally(() => { startingReal = undefined; });
        }
        if (startingReal) await startingReal;
        const refreshed = session.configure(message.config);
        writeFileSync(configPath + '.tmp', JSON.stringify(message.config), { mode: 0o600 });
        renameSync(configPath + '.tmp', configPath);
        await refreshed;
      } catch (error) {
        console.error(error);
      }
      return;
    }
    if (message.type === 'control') {
      const { id, action } = message;
      if (typeof id !== 'string' || !['cancel', 'finish', 'stop'].includes(action)) return;
      try {
        await session.control(id, action);
      } catch {
        send(connection, { type: 'controlError', id, message: action === 'cancel' ? 'Could not cancel the queued prompt' : 'Could not change the active turn' });
      }
      return;
    }
    const { type, id, author, text, images, options, handoff } = message;
    if (type !== 'submit' || typeof id !== 'string' || typeof author !== 'string' || typeof text !== 'string') return;
    const invalid = images !== undefined && pictureError(images);
    if (invalid) return send(connection, { type: 'error', id, message: invalid });
    if (!text.trim() && !images?.length) return;
    reviewing?.controller.abort();
    if (view.modelRequired) return send(connection, { type: 'error', id, message: 'Select available models in agent settings first' });
    if (localChange) return send(connection, { type: 'error', id, message: 'Wait for the VM-local connection change to finish' });
    if (cloning) return send(connection, { type: 'error', id, message: 'Wait for the workspace change to finish' });
    if (handoff !== undefined && (!handoff || typeof handoff.name !== 'string' || !handoff.name.trim()
        || !Number.isInteger(handoff.step) || handoff.step < 0 || handoff.step > 2 * handoffLimit)) {
      return send(connection, { type: 'error', id, message: 'Invalid handoff recipient' });
    }
    const { adminGrant } = message;
    if (adminGrant !== undefined && (typeof adminGrant !== 'string' || !/^[a-f0-9-]{36}$/.test(adminGrant) || handoff || message.thread !== undefined || message.fresh !== undefined)) {
      return send(connection, { type: 'error', id, message: 'Invalid admin permission' });
    }
    submitting++;
    try {
      await session.submit(id, author, text, images, options, handoff, message.thread, message.fresh, adminGrant, message.notification);
      send(connection, { type: 'ack', id });
    } catch {
      const files = images?.some(picture => picture.mimeType === 'application/octet-stream');
      const message = files ? guest ? 'Could not submit attachments' : 'Files require an agent VM'
        : images?.length ? 'Could not submit images. Use PNG, JPEG or WebP with a vision model' : 'Could not submit prompt';
      send(connection, { type: 'error', id, message });
    } finally {
      submitting--;
    }
  }
}

connect();
async function stop() {
  backupStatus?.close();
  socket.onclose = null;
  socket.close();
  await session.close();
  process.exit(0);
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
