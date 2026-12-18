import { renderMarkdown } from './markdown.ts';
import type { Agent, View, ClientMessage, ServerMessage, Settings } from '../../../packages/protocol/index.ts';

type Device = { id: string; name: string; admin: boolean; agents: string[]; lastActive: number };
type Submission = Omit<ClientMessage, 'author'>;
type Message = View['messages'][number];

const pairScreen = document.querySelector<HTMLElement>('#pair-screen')!;
const pairForm = document.querySelector<HTMLFormElement>('#pair-form')!;
const pairCode = document.querySelector<HTMLInputElement>('#pair-code')!;
const pairName = document.querySelector<HTMLInputElement>('#pair-name')!;
const pairSubmit = document.querySelector<HTMLButtonElement>('#pair-submit')!;
const pairError = document.querySelector('#pair-error')!;
const sidebar = document.querySelector<HTMLElement>('#sidebar')!;
const conversation = document.querySelector<HTMLElement>('#conversation')!;
const openSettings = document.querySelector<HTMLAnchorElement>('#open-settings')!;
const settingsPage = document.querySelector<HTMLElement>('#settings')!;
const settingsBack = document.querySelector<HTMLAnchorElement>('#settings-back')!;
const settingsNav = settingsPage.querySelectorAll<HTMLAnchorElement>('#settings-nav a');
const settingsContent = document.querySelector<HTMLElement>('#settings-content')!;
const settingsPanels = settingsContent.querySelectorAll<HTMLElement>('[data-section]');
const settingsStatus = document.querySelector<HTMLElement>('#settings-status')!;
const globalForm = settingsPage.querySelector<HTMLFormElement>('[data-scope="global"]')!;
const profileEditors = document.querySelector('#profile-editors')!;
const profileEditor = document.querySelector<HTMLTemplateElement>('#profile-editor')!;
const agentEditors = document.querySelector('#agent-editors')!;
const agentEditor = document.querySelector<HTMLTemplateElement>('#agent-editor')!;
const noSettingsAgents = document.querySelector<HTMLElement>('#no-settings-agents')!;
const deviceList = document.querySelector('#device-list')!;
const deviceRow = document.querySelector<HTMLTemplateElement>('#device-row')!;
const devicesError = document.querySelector('#devices-error')!;
const inviteForm = document.querySelector<HTMLFormElement>('#invite-form')!;
const inviteAdmin = document.querySelector<HTMLInputElement>('#invite-admin')!;
const inviteAgents = document.querySelector<HTMLFieldSetElement>('#invite-agents')!;
const inviteAgentList = document.querySelector('#invite-agent-list')!;
const noInviteAgents = document.querySelector<HTMLElement>('#no-invite-agents')!;
const inviteSubmit = document.querySelector<HTMLButtonElement>('#invite-submit')!;
const inviteError = document.querySelector('#invite-error')!;
const inviteResult = document.querySelector<HTMLElement>('#invite-result')!;
const inviteUrl = document.querySelector<HTMLInputElement>('#invite-url')!;
const copyInvite = document.querySelector<HTMLButtonElement>('#copy-invite')!;
const inviteExpires = document.querySelector('#invite-expires')!;
const inviteQr = document.querySelector<HTMLCanvasElement>('#invite-qr')!;
const agentList = document.querySelector('#agents')!;
const agentLink = document.querySelector<HTMLTemplateElement>('#agent-link')!;
const agentSelect = document.querySelector<HTMLSelectElement>('#agent-select')!;
const agentName = document.querySelector('#agent-name')!;
const git = document.querySelector<HTMLDetailsElement>('#git')!;
const badge = document.querySelector<HTMLElement>('#badge')!;
const status = document.querySelector('#status')!;
const statusDot = document.querySelector<HTMLElement>('#status-dot')!;
const timeline = document.querySelector<HTMLElement>('#timeline')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const emptyAvatar = document.querySelector('#empty-avatar')!;
const emptyName = document.querySelector('#empty-name')!;
const messages = document.querySelector('#messages')!;
const activityTemplate = document.querySelector<HTMLTemplateElement>('#activity-template')!;
const working = document.querySelector<HTMLElement>('#working')!;
const queue = document.querySelector<HTMLElement>('#queue')!;
const queueCount = document.querySelector('#queue-count')!;
const queuedPrompts = document.querySelector('#queued-prompts')!;
const composer = document.querySelector<HTMLFormElement>('#composer')!;
const prompt = document.querySelector<HTMLTextAreaElement>('#prompt')!;
const send = document.querySelector<HTMLButtonElement>('#send')!;
const feedback = document.querySelector('#feedback')!;
const device = document.querySelector('#device')!;

const statusLabels = { idle: 'Idle', running: 'Running', finished: 'Finished', error: 'Error', offline: 'Offline', connecting: 'Connecting', reconnecting: 'Reconnecting' };
let agents: Agent[] = [];
let listState: 'connecting' | 'reconnecting' | undefined = 'connecting';
let selected: Agent | undefined;
let currentDevice: Device | undefined;

let settingsSection: string | undefined;
let settings: Settings | undefined;
let loadingSettings = false;
let savingSettings = false;
let creatingInvite = false;
let stopDirectory: (() => void) | undefined;
let stopLive: (() => void) | undefined;
let live: WebSocket | undefined;
let view: View | undefined;
let outbox = loadOutbox();

function agentPath(agent: Agent) {
  return `/c/${encodeURIComponent(agent.slug)}`;
}

function outboxKey(agent: Agent) {
  return `cloud-agents-outbox:${agent.id}`;
}

function loadOutbox(agent?: Agent): { draft: string; pending: Submission[]; error: string } {
  const saved = agent && sessionStorage.getItem(outboxKey(agent));
  return saved ? JSON.parse(saved) : { draft: '', pending: [], error: '' };
}

function saveOutbox() {
  outbox.draft = prompt.value;
  const key = outboxKey(selected!);
  if (outbox.draft || outbox.pending.length || outbox.error) sessionStorage.setItem(key, JSON.stringify(outbox));
  else sessionStorage.removeItem(key);
}

function renderAgents() {
  const links = new Map(Array.from(agentList.querySelectorAll('a'), link => [link.pathname, link]));
  const placeholder = new Option('Agents', '');
  placeholder.disabled = placeholder.hidden = true;
  const options = [placeholder];
  for (const [index, agent] of agents.entries()) {
    const path = agentPath(agent);
    const state = listState ?? agent.status;
    const link = links.get(path) ?? agentLink.content.firstElementChild!.cloneNode(true) as HTMLAnchorElement;
    link.href = path;
    link.setAttribute('aria-current', String(agent.id === selected?.id));
    link.querySelector('.avatar')!.textContent = agent.name.charAt(0).toUpperCase();
    link.querySelector('strong')!.textContent = agent.name;
    link.querySelector('.agent-status')!.textContent = statusLabels[state];
    link.querySelector<HTMLElement>('.dot')!.dataset.state = state;
    if (agentList.children[index] !== link) agentList.insertBefore(link, agentList.children[index] ?? null);
    options.push(new Option(`${agent.name} · ${statusLabels[state]}`, path));
  }
  while (agentList.childElementCount > agents.length) agentList.lastElementChild!.remove();
  agentSelect.replaceChildren(...options);
  agentSelect.disabled = !agents.length;
  agentSelect.value = selected ? agentPath(selected) : '';
}

function renderAgent() {
  const name = selected?.name ?? '';
  const initial = name.charAt(0).toUpperCase();
  agentName.textContent = selected ? name : 'Agents';
  if (!settingsSection) document.title = selected ? `${name} · Cloud Agents` : 'Cloud Agents';
  emptyName.textContent = name;
  emptyAvatar.textContent = initial;
  prompt.placeholder = selected ? `Message ${name}…` : 'Message…';
  for (const row of messages.querySelectorAll('.assistant')) {
    row.querySelector('.avatar')!.textContent = initial;
    row.querySelector('h2')!.textContent = name;
  }
}

function renderStatus(state?: keyof typeof statusLabels) {
  badge.hidden = !state;
  if (state && status.textContent !== statusLabels[state]) status.textContent = statusLabels[state];
  statusDot.dataset.state = state ?? '';
  working.hidden = state !== 'running';
  updateSend();
}

function updateSend() {
  send.disabled = live?.readyState !== WebSocket.OPEN || !prompt.value.trim();
}

function renderFeedback() {
  feedback.toggleAttribute('data-error', Boolean(outbox.error));
  feedback.textContent = outbox.error || (outbox.pending.length ? `Awaiting confirmation (${outbox.pending.length})` : '');
}

function renderMessage(message: Message) {
  const row = document.createElement('article');
  const avatar = document.createElement('span');
  const content = document.createElement('div');
  const heading = document.createElement('h2');
  const text = document.createElement('div');
  row.className = `message ${message.role}`;
  avatar.className = message.role === 'assistant' ? 'avatar agent-avatar' : 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = { user: 'D', assistant: selected!.name.charAt(0).toUpperCase(), tool: '›_' }[message.role];
  heading.textContent = { user: message.author ?? 'Device', assistant: selected!.name, tool: 'Tool' }[message.role];
  text.className = message.role === 'assistant' ? 'message-text markdown' : 'message-text';
  content.className = 'message-content';
  content.append(heading, text);
  row.append(avatar, content);
  return row;
}

function updateMessage(row: Element, message: Message, previous?: Message) {
  const text = row.querySelector<HTMLElement>('.message-text')!;
  if (message.text !== previous?.text) {
    if (message.role === 'assistant') renderMarkdown(text, message.text);
    else text.textContent = message.text;
  }
  if (message.role !== 'tool') return;
  const info = message.activity;
  const details = row.querySelector<HTMLElement>('.activity');
  row.classList.toggle('worker', Boolean(info));
  text.hidden = row.querySelector('h2')!.hidden = Boolean(info);
  if (!info) {
    details?.remove();
    return;
  }
  const activity = details ?? activityTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
  if (info.status !== previous?.activity?.status) {
    activity.dataset.status = info.status;
    activity.querySelector('.activity-status')!.textContent = info.status;
    activity.querySelector('.activity-heading')!.textContent = info.status === 'running' ? 'Activity' : 'Result';
  }
  if (info.task !== previous?.activity?.task || info.label !== previous?.activity?.label) {
    const title = info.label ?? info.task.split(/[.\n]/)[0].slice(0, 70);
    activity.querySelector('.activity-title')!.textContent = 'Subagent · ' + title;
    renderMarkdown(activity.querySelector<HTMLElement>('.activity-task')!, info.task);
  }
  if (info.detail !== previous?.activity?.detail) {
    renderMarkdown(activity.querySelector<HTMLElement>('.activity-detail')!, info.detail);
  }
  if (!details) row.querySelector('.message-content')!.append(activity);
}

function renderView(next: View) {
  const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
  git.hidden = !selected?.coding || !next.git;
  if (next.git) {
    const { branch, changes } = next.git;
    git.querySelector('summary')!.textContent = `${branch} · ${changes.length} changed`;
    git.querySelector('pre')!.textContent = changes.join('\n');
  }
  const rows = new Map<string, { message: Message; row: Element }[]>();
  view?.messages.forEach((message, index) => {
    const list = rows.get(message.id) ?? [];
    list.push({ message, row: messages.children[index] });
    rows.set(message.id, list);
  });
  for (const [index, message] of next.messages.entries()) {
    const previous = rows.get(message.id)?.shift();
    const reuse = previous && previous.message.role === message.role && previous.message.author === message.author;
    const row = reuse ? previous.row : renderMessage(message);
    updateMessage(row, message, reuse ? previous.message : undefined);
    if (messages.children[index] !== row) messages.insertBefore(row, messages.children[index] ?? null);
  }
  while (messages.childElementCount > next.messages.length) messages.lastElementChild!.remove();
  empty.hidden = next.messages.length > 0 || next.status === 'running';

  if (next.queue.length !== view?.queue.length || next.queue.some((text, index) => text !== view?.queue[index])) {
    queuedPrompts.replaceChildren(...next.queue.map(text => {
      const item = document.createElement('li');
      item.textContent = text;
      return item;
    }));
    queueCount.textContent = String(next.queue.length);
    queue.hidden = !next.queue.length;
  }
  view = next;
  renderStatus(view.status);
  if (atBottom) timeline.scrollTop = timeline.scrollHeight;
}

function connect(path: string, receive: (data: string, socket: WebSocket) => void, disconnected: () => void) {
  const url = new URL(path, location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let socket: WebSocket;
  let stopped = false;
  let retryDelay = 400;

  function open() {
    if (stopped) return;
    const connection = new WebSocket(url);
    socket = connection;
    connection.onopen = () => { retryDelay = 400; };
    connection.onmessage = event => {
      if (!stopped) receive(event.data, connection);
    };
    connection.onclose = event => {
      if (stopped) return;
      if (event.code === 4001) {
        showPairing('Pair this device again');
        return;
      }
      disconnected();
      setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5000);
    };
  }

  open();
  return () => {
    stopped = true;
    socket.close();
  };
}

function receiveLive(data: string, socket: WebSocket) {
  const message: ServerMessage = JSON.parse(data);
  switch (message.type) {
    case 'view': {
      const retry = !live;
      live = socket;
      renderView(message.view);
      if (retry) for (const request of outbox.pending) socket.send(JSON.stringify(request));
      break;
    }
    case 'offline':
      live = undefined;
      renderStatus('offline');
      break;
    case 'ack':
    case 'error': {
      const index = outbox.pending.findIndex(request => request.id === message.id);
      if (index < 0) break;
      const [request] = outbox.pending.splice(index, 1);
      if (message.type === 'error') {
        if (!prompt.value) prompt.value = request.text;
        outbox.error = message.message;
      }
      saveOutbox();
      updateSend();
      renderFeedback();
      break;
    }
  }
}

function selectAgent(agent: Agent | undefined) {
  const previous = selected;
  selected = agent;
  if (previous?.id === agent?.id) {
    if (previous?.name !== agent?.name) renderAgent();
    if (agent?.coding !== previous?.coding) git.hidden = !agent?.coding || !view?.git;
    return;
  }

  stopLive?.();
  stopLive = undefined;
  live = undefined;
  view = undefined;
  git.open = false;
  git.hidden = true;
  messages.replaceChildren();
  queuedPrompts.replaceChildren();
  queue.hidden = empty.hidden = true;
  outbox = loadOutbox(agent);
  prompt.value = outbox.draft;
  prompt.disabled = !agent;
  renderAgent();
  renderFeedback();
  if (agent) {
    renderStatus(agent.status);
    stopLive = connect(`/live/${encodeURIComponent(agent.id)}`, receiveLive, () => {
      live = undefined;
      renderStatus('reconnecting');
    });
  }
}

function syncAgents(navigate = false) {
  const current = agents.find(agent => agent.id === selected?.id);
  const requested = agents.find(agent => agentPath(agent) === location.pathname);
  const next = (navigate ? requested ?? current : current ?? requested) ?? agents[0];
  selectAgent(next);
  if (!next) renderStatus(listState);
  else if (!settingsSection && location.pathname !== agentPath(next)) history.replaceState(null, '', agentPath(next));
  settingsBack.href = next ? agentPath(next) : '/';
  renderAgents();
}

function syncRoute() {
  const section = Array.from(settingsPanels).find(panel => `/settings/${panel.dataset.section}` === location.pathname)?.dataset.section;
  const previous = settingsSection;
  settingsSection = currentDevice?.admin ? section : undefined;
  sidebar.hidden = conversation.hidden = Boolean(settingsSection);
  settingsPage.hidden = !settingsSection;
  syncAgents(true);
  if (!settingsSection) {
    if (previous) renderAgent();
    return;
  }

  document.title = 'Settings · Cloud Agents';
  if (previous === settingsSection) return;
  if (!previous && !savingSettings) clearSettings();
  for (const panel of settingsPanels) panel.hidden = panel.dataset.section !== settingsSection;
  for (const link of settingsNav) {
    if (link.pathname === location.pathname) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  settingsContent.scrollTop = 0;
  settingsStatus.hidden = settingsSection === 'devices';
  if (settingsSection === 'devices') void loadDevices(currentDevice!);
  else if (!settings && !loadingSettings) void loadSettings(currentDevice!);
}

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function readPairLink() {
  if (!location.hash.startsWith('#pair=')) return;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  if (!currentDevice) pairCode.value = params.get('pair')!;
}

function showPairing(error = '') {
  stopDirectory?.();
  stopDirectory = undefined;
  currentDevice = undefined;
  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const key = sessionStorage.key(i)!;
    if (key.startsWith('cloud-agents-')) sessionStorage.removeItem(key);
  }
  agents = [];
  listState = 'connecting';
  settingsSection = undefined;
  selectAgent(undefined);
  renderAgents();
  clearSettings();
  loadingSettings = savingSettings = false;
  deviceList.replaceChildren();
  inviteAgentList.replaceChildren();
  inviteError.textContent = '';
  inviteForm.reset();
  inviteResult.hidden = true;
  inviteUrl.value = '';
  inviteQr.width = 0;
  sidebar.hidden = conversation.hidden = openSettings.hidden = settingsPage.hidden = true;
  document.body.classList.add('pairing');
  document.title = 'Cloud Agents';
  device.textContent = '';
  pairError.textContent = error;
  pairScreen.hidden = pairSubmit.disabled = false;
  if (matchMedia('(hover: hover) and (pointer: fine)').matches) (pairCode.value ? pairName : pairCode).focus();
}

function startSession(profile: Device) {
  currentDevice = profile;
  device.textContent = profile.name;
  pairForm.reset();
  pairScreen.hidden = true;
  document.body.classList.remove('pairing');
  openSettings.hidden = !profile.admin;
  syncRoute();
  stopDirectory = connect('/agents', data => {
    const message: { type: 'agents'; agents: Agent[] } = JSON.parse(data);
    const changed = agents.length !== message.agents.length || message.agents.some((agent, i) =>
      agent.id !== agents[i].id || agent.name !== agents[i].name);
    agents = message.agents;
    listState = undefined;
    syncAgents();
    if (changed && settingsSection === 'devices') renderInviteAgents();
  }, () => {
    listState = 'reconnecting';
    syncAgents();
  });
}

function clearSettings() {
  settings = undefined;
  settingsStatus.textContent = '';
  globalForm.hidden = noSettingsAgents.hidden = true;
  profileEditors.replaceChildren();
  agentEditors.replaceChildren();
}

function updatePreview(form: HTMLFormElement) {
  const profileId = form.querySelector('select')!.value;
  const profile = settings!.profiles.find(entry => entry.id === profileId)!;
  const layers = [settings!.system, settings!.global, profile.instructions, form.querySelector('textarea')!.value];
  form.querySelectorAll('.instruction-preview li p').forEach((text, index) => {
    text.textContent = layers[index] || 'None';
  });
}

function modelFields(form: HTMLFormElement, agent: Settings['agents'][number]) {
  const catalog = agent.catalog;
  if (!catalog?.models.length) return;
  const container = form.querySelector('.model-settings')!;
  const template = document.querySelector<HTMLTemplateElement>('#model-editor')!;
  for (const role of ['orchestrator', 'worker'] as const) {
    const section = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    section.querySelector('h3')!.textContent = role === 'worker' ? 'Subagents' : 'Orchestrator';
    const [model, thinking] = section.querySelectorAll('select');
    model.name = role;
    thinking.name = role + 'Thinking';
    if (role === 'worker') model.add(new Option('Same as orchestrator', ''));
    for (const option of catalog.models) model.add(new Option(option.id, option.id));
    model.value = agent[role]?.modelId ?? (role === 'worker' ? '' : catalog.defaultModel);
    const levels = () => {
      const supported = catalog.models.find(entry => entry.id === model.value)?.levels ?? [];
      thinking.replaceChildren(new Option(model.value ? 'Pi default' : 'Same as orchestrator', ''),
        ...supported.map(level => new Option(level, level)));
      thinking.disabled = !model.value;
    };
    levels();
    thinking.value = agent[role]?.thinking ?? '';
    model.addEventListener('change', levels);
    container.append(section);
  }
}

function modelChoices(data: FormData) {
  if (!data.has('orchestrator')) return {};
  const choice = (role: string) => data.get(role) ? { modelId: data.get(role), thinking: data.get(role + 'Thinking') } : null;
  return { orchestrator: choice('orchestrator'), worker: choice('worker') };
}

async function loadSettings(device: Device) {
  loadingSettings = true;
  settingsStatus.removeAttribute('data-error');
  settingsStatus.textContent = 'Loading settings…';
  try {
    const next = await api<Settings>('/api/settings');
    if (currentDevice !== device) return;
    settings = next;
    globalForm.querySelector('textarea')!.value = next.global;
    globalForm.querySelector('.save-status')!.textContent = '';
    globalForm.hidden = false;
    profileEditors.replaceChildren(...next.profiles.map(profile => {
      const form = profileEditor.content.firstElementChild!.cloneNode(true) as HTMLFormElement;
      form.dataset.id = profile.id;
      form.querySelector('h3')!.textContent = profile.name;
      const tools = ['Shared and agent instructions', 'Subagents'];
      if (profile.coding) tools.push('Shell and file tools', 'Git branch and changed files');
      for (const tool of tools) {
        const item = document.createElement('li');
        item.textContent = tool;
        form.querySelector('.capabilities')!.append(item);
      }
      form.querySelector('textarea')!.value = profile.instructions;
      return form;
    }));
    agentEditors.replaceChildren(...next.agents.map(agent => {
      const editor = agentEditor.content.firstElementChild!.cloneNode(true) as HTMLDetailsElement;
      const form = editor.querySelector('form')!;
      editor.open = next.agents.length === 1;
      form.dataset.id = agent.id;
      editor.querySelector('.editor-name')!.textContent = agent.name;
      editor.querySelector('.editor-profile')!.textContent = next.profiles.find(profile => profile.id === agent.profile)!.name;
      form.querySelector('input')!.value = agent.name;
      const select = form.querySelector('select')!;
      select.replaceChildren(...next.profiles.map(profile => new Option(profile.name, profile.id)));
      select.value = agent.profile;
      modelFields(form, agent);
      form.querySelector('textarea')!.value = agent.instructions;
      updatePreview(form);
      return editor;
    }));
    noSettingsAgents.hidden = Boolean(next.agents.length);
    settingsStatus.textContent = '';
  } catch (error) {
    if (currentDevice !== device) return;
    settingsStatus.setAttribute('data-error', '');
    settingsStatus.textContent = (error as Error).message;
  } finally {
    if (currentDevice === device) loadingSettings = false;
  }
}

function renderDevices(devices: Device[], profile: Device) {
  deviceList.replaceChildren(...devices.map(entry => {
    const row = deviceRow.content.firstElementChild!.cloneNode(true) as HTMLElement;
    const self = entry.id === profile.id;
    row.querySelector('.device-name')!.textContent = self ? `${entry.name} (this device)` : entry.name;
    const access = entry.agents.map(id => agents.find(agent => agent.id === id)?.name ?? id);
    row.querySelector('.device-access')!.textContent = entry.admin ? 'Admin access' : `Agents: ${access.join(', ') || 'None'}`;
    row.querySelector('.device-active')!.textContent = `Last active: ${new Date(entry.lastActive).toLocaleString()}`;
    const revoke = row.querySelector<HTMLButtonElement>('.revoke')!;
    revoke.hidden = self;
    revoke.setAttribute('aria-label', `Revoke ${entry.name}`);
    revoke.addEventListener('click', async () => {
      if (!confirm(`Revoke access for ${entry.name}?`)) return;
      revoke.disabled = true;
      devicesError.textContent = '';
      try {
        await api('/api/revoke', { id: entry.id });
        row.remove();
      } catch (error) {
        if (currentDevice === profile) devicesError.textContent = (error as Error).message;
        revoke.disabled = false;
      }
    });
    return row;
  }));
}

function selectedGrants() {
  return Array.from(inviteAgentList.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value);
}

function updateInvite() {
  inviteAgents.hidden = inviteAdmin.checked;
  inviteSubmit.disabled = creatingInvite || (!inviteAdmin.checked && !selectedGrants().length);
}

function renderInviteAgents() {
  const checked = new Set(selectedGrants());
  inviteAgentList.replaceChildren(...agents.map(agent => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    label.className = 'choice';
    input.type = 'checkbox';
    input.value = agent.id;
    input.checked = checked.has(agent.id);
    label.append(input, agent.name);
    return label;
  }));
  noInviteAgents.hidden = agents.length > 0;
  updateInvite();
}

pairForm.addEventListener('submit', async event => {
  event.preventDefault();
  const code = pairCode.value.trim();
  const name = pairName.value.trim();
  if (!code || !name) {
    pairError.textContent = 'Enter a pairing code and device name';
    return;
  }
  pairSubmit.disabled = true;
  pairError.textContent = '';
  try {
    startSession(await api<Device>('/api/pair', { code, name }));
  } catch (error) {
    pairError.textContent = (error as Error).message;
  } finally {
    pairSubmit.disabled = false;
  }
});

async function loadDevices(profile: Device) {
  devicesError.textContent = '';
  deviceList.replaceChildren();
  renderInviteAgents();
  try {
    const devices = await api<Device[]>('/api/devices');
    if (currentDevice === profile) renderDevices(devices, profile);
  } catch (error) {
    if (currentDevice === profile) devicesError.textContent = (error as Error).message;
  }
}

settingsPage.addEventListener('input', event => {
  const form = (event.target as HTMLElement).closest<HTMLFormElement>('form[data-scope]');
  if (!form) return;
  form.querySelector('.save-status')!.textContent = '';
  if (form.dataset.scope === 'agent') updatePreview(form);
});

settingsPage.addEventListener('submit', async event => {
  const form = event.target as HTMLFormElement;
  const { scope, id } = form.dataset;
  if (!scope) return;
  event.preventDefault();
  const device = currentDevice;
  if (!device?.admin || savingSettings) return;
  const data = new FormData(form);
  const instructions = data.get('instructions');
  const body = scope === 'global' ? { scope, instructions }
    : scope === 'profile' ? { scope, id, instructions }
    : { scope, id, instructions, name: data.get('name'), profile: data.get('profile'), ...modelChoices(data) };
  const buttons = settingsPage.querySelectorAll<HTMLButtonElement>('form[data-scope] button');
  const fields = form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input:enabled, textarea:enabled, select:enabled');
  const status = form.querySelector('.save-status')!;
  savingSettings = true;
  for (const field of [...buttons, ...fields]) field.disabled = true;
  status.removeAttribute('data-error');
  status.textContent = 'Saving…';
  try {
    const next = await api<Settings>('/api/settings', body);
    if (currentDevice !== device) return;
    settings = next;
    if (scope === 'agent') {
      const agent = next.agents.find(entry => entry.id === id)!;
      form.querySelector('input')!.value = agent.name;
      form.parentElement!.querySelector('.editor-name')!.textContent = agent.name;
      form.parentElement!.querySelector('.editor-profile')!.textContent = next.profiles.find(profile => profile.id === agent.profile)!.name;
    }
    agentEditors.querySelectorAll('form').forEach(updatePreview);
    status.textContent = 'Saved';
  } catch (error) {
    if (currentDevice !== device) return;
    status.setAttribute('data-error', '');
    status.textContent = (error as Error).message;
  } finally {
    if (currentDevice === device) {
      for (const field of [...buttons, ...fields]) field.disabled = false;
      savingSettings = false;
    }
  }
});

inviteForm.addEventListener('change', updateInvite);
inviteForm.addEventListener('submit', async event => {
  event.preventDefault();
  const profile = currentDevice!;
  const admin = inviteAdmin.checked;
  const grants = admin ? [] : selectedGrants();
  creatingInvite = true;
  updateInvite();
  inviteResult.hidden = inviteQr.hidden = true;
  inviteError.textContent = '';
  try {
    const { code, expires } = await api<{ code: string; expires: number }>('/api/invite', { admin, agents: grants });
    if (currentDevice !== profile) return;
    const url = new URL('/', location.origin);
    url.hash = `pair=${encodeURIComponent(code)}`;
    inviteUrl.value = url.href;
    copyInvite.textContent = 'Copy';
    inviteExpires.textContent = `Expires: ${new Date(expires).toLocaleString()}`;
    inviteResult.hidden = false;

    const response = await fetch('/api/qr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url.href }),
    });
    if (response.status === 503) return;
    if (!response.ok) throw new Error((await response.json()).error);
    const image = await createImageBitmap(await response.blob());
    if (currentDevice === profile) {
      inviteQr.width = image.width;
      inviteQr.height = image.height;
      inviteQr.getContext('2d')!.drawImage(image, 0, 0);
      inviteQr.hidden = false;
    }
    image.close();
  } catch (error) {
    if (currentDevice === profile) inviteError.textContent = (error as Error).message;
  } finally {
    creatingInvite = false;
    updateInvite();
  }
});

copyInvite.addEventListener('click', async () => {
  inviteUrl.focus();
  inviteUrl.select();
  try {
    await navigator.clipboard.writeText(inviteUrl.value);
    copyInvite.textContent = 'Copied';
  } catch {
    inviteError.textContent = 'Copy the selected URL';
  }
});

prompt.addEventListener('input', () => {
  saveOutbox();
  updateSend();
});
prompt.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!send.disabled) composer.requestSubmit();
});
composer.addEventListener('submit', event => {
  event.preventDefault();
  const text = prompt.value.trim();
  if (live?.readyState !== WebSocket.OPEN || !text) return;
  const request: Submission = { type: 'submit', id: crypto.randomUUID(), text };
  outbox.pending.push(request);
  prompt.value = '';
  outbox.error = '';
  saveOutbox();
  live.send(JSON.stringify(request));
  updateSend();
  renderFeedback();
});

function navigate(path: string) {
  if (path !== location.pathname) history.pushState(null, '', path);
  syncRoute();
}

agentSelect.addEventListener('change', () => navigate(agentSelect.value));
document.addEventListener('click', event => {
  if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = (event.target as Element).closest<HTMLAnchorElement>('#agents a, #settings-nav a, #settings-back, #open-settings');
  if (!link) return;
  event.preventDefault();
  navigate(link.pathname);
});
window.addEventListener('popstate', () => {
  readPairLink();
  if (currentDevice) syncRoute();
});

readPairLink();
try {
  const profile = await api<Device | null>('/api/me');
  if (profile) startSession(profile);
  else showPairing();
} catch (error) {
  pairError.textContent = (error as Error).message;
  pairSubmit.disabled = false;
}
