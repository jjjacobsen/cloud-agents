import type { Agent, View, ClientMessage, ServerMessage } from '../../../packages/protocol/index.ts';

type Device = { id: string; name: string; admin: boolean; agents: string[]; lastActive: number };
type Submission = Omit<ClientMessage, 'author'>;

const pairScreen = document.querySelector<HTMLElement>('#pair-screen')!;
const pairForm = document.querySelector<HTMLFormElement>('#pair-form')!;
const pairCode = document.querySelector<HTMLInputElement>('#pair-code')!;
const pairName = document.querySelector<HTMLInputElement>('#pair-name')!;
const pairSubmit = document.querySelector<HTMLButtonElement>('#pair-submit')!;
const pairError = document.querySelector('#pair-error')!;
const sidebar = document.querySelector<HTMLElement>('#sidebar')!;
const conversation = document.querySelector<HTMLElement>('#conversation')!;
const openDevices = document.querySelector<HTMLButtonElement>('#open-devices')!;
const devicesDialog = document.querySelector<HTMLDialogElement>('#devices')!;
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
const badge = document.querySelector<HTMLElement>('#badge')!;
const status = document.querySelector('#status')!;
const statusDot = document.querySelector<HTMLElement>('#status-dot')!;
const timeline = document.querySelector<HTMLElement>('#timeline')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const emptyAvatar = document.querySelector('#empty-avatar')!;
const emptyName = document.querySelector('#empty-name')!;
const messages = document.querySelector('#messages')!;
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
let creatingInvite = false;
let stopDirectory: (() => void) | undefined;
let stopLive: (() => void) | undefined;
let live: WebSocket | undefined;
let view: View | undefined;
let outbox = loadOutbox();

function agentHash(agent: Agent) {
  return `#${encodeURIComponent(agent.id)}`;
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
  const links = new Map(Array.from(agentList.querySelectorAll('a'), link => [link.hash, link]));
  const placeholder = new Option('Agents', '');
  placeholder.disabled = placeholder.hidden = true;
  const options = [placeholder];
  for (const [index, agent] of agents.entries()) {
    const hash = agentHash(agent);
    const state = listState ?? agent.status;
    const link = links.get(hash) ?? agentLink.content.firstElementChild!.cloneNode(true) as HTMLAnchorElement;
    link.href = hash;
    link.setAttribute('aria-current', String(agent.id === selected?.id));
    link.querySelector('.avatar')!.textContent = agent.name.charAt(0).toUpperCase();
    link.querySelector('strong')!.textContent = agent.name;
    link.querySelector('.agent-status')!.textContent = statusLabels[state];
    link.querySelector<HTMLElement>('.dot')!.dataset.state = state;
    if (agentList.children[index] !== link) agentList.insertBefore(link, agentList.children[index] ?? null);
    options.push(new Option(`${agent.name} · ${statusLabels[state]}`, hash));
  }
  while (agentList.childElementCount > agents.length) agentList.lastElementChild!.remove();
  agentSelect.replaceChildren(...options);
  agentSelect.disabled = !agents.length;
  agentSelect.value = selected ? agentHash(selected) : '';
}

function renderAgent() {
  const name = selected?.name ?? '';
  const initial = name.charAt(0).toUpperCase();
  agentName.textContent = selected ? name : 'Agents';
  document.title = selected ? `${name} · Cloud Agents` : 'Cloud Agents';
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

function renderMessage(message: View['messages'][number]) {
  const row = document.createElement('article');
  const avatar = document.createElement('span');
  const content = document.createElement('div');
  const heading = document.createElement('h2');
  const text = document.createElement('p');
  row.className = `message ${message.role}`;
  avatar.className = message.role === 'assistant' ? 'avatar agent-avatar' : 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = { user: 'D', assistant: selected!.name.charAt(0).toUpperCase(), tool: '›_' }[message.role];
  heading.textContent = { user: message.author ?? 'Device', assistant: selected!.name, tool: 'Tool' }[message.role];
  text.textContent = message.text;
  content.className = 'message-content';
  content.append(heading, text);
  row.append(avatar, content);
  return row;
}

function renderView(next: View) {
  const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 80;
  for (const [index, message] of next.messages.entries()) {
    const previous = view?.messages[index];
    if (previous && previous.id === message.id && previous.role === message.role && previous.author === message.author) {
      if (previous.text !== message.text) messages.children[index].querySelector('p')!.textContent = message.text;
    } else {
      const row = renderMessage(message);
      if (previous) messages.children[index].replaceWith(row);
      else messages.append(row);
    }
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
    return;
  }

  stopLive?.();
  stopLive = undefined;
  live = undefined;
  view = undefined;
  messages.replaceChildren();
  queuedPrompts.replaceChildren();
  queue.hidden = empty.hidden = true;
  outbox = loadOutbox(agent);
  prompt.value = outbox.draft;
  prompt.disabled = !agent;
  renderAgent();
  renderFeedback();
  if (agent) {
    renderStatus('connecting');
    stopLive = connect(`/live/${encodeURIComponent(agent.id)}`, receiveLive, () => {
      live = undefined;
      renderStatus('reconnecting');
    });
  }
}

function syncAgents() {
  if (!location.hash && agents.length) history.replaceState(null, '', agentHash(agents[0]));
  selectAgent(agents.find(agent => agentHash(agent) === location.hash));
  if (!selected) renderStatus(listState);
  renderAgents();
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
  history.replaceState(null, '', selected ? agentHash(selected) : location.pathname + location.search);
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
  syncAgents();
  devicesDialog.close();
  deviceList.replaceChildren();
  inviteAgentList.replaceChildren();
  inviteError.textContent = '';
  inviteForm.reset();
  inviteResult.hidden = true;
  inviteUrl.value = '';
  inviteQr.width = 0;
  sidebar.hidden = conversation.hidden = openDevices.hidden = true;
  device.textContent = '';
  pairError.textContent = error;
  pairScreen.hidden = false;
  (pairCode.value ? pairName : pairCode).focus();
}

function startSession(profile: Device) {
  currentDevice = profile;
  device.textContent = profile.name;
  pairForm.reset();
  pairScreen.hidden = true;
  sidebar.hidden = conversation.hidden = false;
  openDevices.hidden = !profile.admin;
  stopDirectory = connect('/agents', data => {
    const message: { type: 'agents'; agents: Agent[] } = JSON.parse(data);
    const changed = agents.length !== message.agents.length || message.agents.some((agent, i) =>
      agent.id !== agents[i].id || agent.name !== agents[i].name);
    agents = message.agents;
    listState = undefined;
    syncAgents();
    if (changed && devicesDialog.open) renderInviteAgents();
  }, () => {
    listState = 'reconnecting';
    syncAgents();
  });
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

openDevices.addEventListener('click', async () => {
  const profile = currentDevice!;
  devicesError.textContent = '';
  deviceList.replaceChildren();
  renderInviteAgents();
  devicesDialog.showModal();
  try {
    const devices = await api<Device[]>('/api/devices');
    if (currentDevice === profile) renderDevices(devices, profile);
  } catch (error) {
    if (currentDevice === profile) devicesError.textContent = (error as Error).message;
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

agentSelect.addEventListener('change', () => { location.hash = agentSelect.value; });
window.addEventListener('hashchange', () => {
  readPairLink();
  if (currentDevice) syncAgents();
});

readPairLink();
try {
  const profile = await api<Device | null>('/api/me');
  if (profile) startSession(profile);
  else showPairing();
} catch (error) {
  pairError.textContent = (error as Error).message;
  pairScreen.hidden = false;
}
