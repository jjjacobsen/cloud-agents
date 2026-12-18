import type { Agent, View, ClientMessage, ServerMessage } from '../../../packages/protocol/index.ts';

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

const deviceKey = 'cloud-agents-device';
const author = sessionStorage.getItem(deviceKey) ?? `Device ${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
sessionStorage.setItem(deviceKey, author);
device.textContent = author;

const statusLabels = { idle: 'Idle', running: 'Running', finished: 'Finished', error: 'Error', offline: 'Offline', connecting: 'Connecting', reconnecting: 'Reconnecting' };
let agents: Agent[] = [];
let listState: 'connecting' | 'reconnecting' | undefined = 'connecting';
let selected: Agent | undefined;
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

function loadOutbox(agent?: Agent): { draft: string; pending: ClientMessage[]; error: string } {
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
    connection.onclose = () => {
      if (stopped) return;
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
  const request: ClientMessage = { type: 'submit', id: crypto.randomUUID(), author, text };
  outbox.pending.push(request);
  prompt.value = '';
  outbox.error = '';
  saveOutbox();
  live.send(JSON.stringify(request));
  updateSend();
  renderFeedback();
});

agentSelect.addEventListener('change', () => { location.hash = agentSelect.value; });
window.addEventListener('hashchange', syncAgents);
connect('/agents', data => {
  const message: { type: 'agents'; agents: Agent[] } = JSON.parse(data);
  agents = message.agents;
  listState = undefined;
  syncAgents();
}, () => {
  listState = 'reconnecting';
  syncAgents();
});
