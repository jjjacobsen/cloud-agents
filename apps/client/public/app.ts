import type { View, ClientMessage, ServerMessage } from '../../../packages/protocol/index.ts';

const agentStatus = document.querySelector('#agent-status')!;
const agentDot = document.querySelector<HTMLElement>('#agent-dot')!;
const status = document.querySelector('#status')!;
const statusDot = document.querySelector<HTMLElement>('#status-dot')!;
const timeline = document.querySelector<HTMLElement>('#timeline')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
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

const pending = new Map<string, ClientMessage>();
const statusLabels = { idle: 'Idle', running: 'Running', finished: 'Finished', error: 'Error', offline: 'Offline', connecting: 'Connecting', reconnecting: 'Reconnecting' };
let socket: WebSocket;
let available = false;
let retryDelay = 400;
let view: View | undefined;
let submissionError = '';

function renderStatus(state: keyof typeof statusLabels) {
  const label = statusLabels[state];
  if (status.textContent !== label) {
    status.textContent = label;
    agentStatus.textContent = label;
  }
  statusDot.dataset.state = agentDot.dataset.state = state === 'reconnecting' ? 'connecting' : state;
  working.hidden = state !== 'running';
  updateSend();
}

function canSend() {
  return available && socket.readyState === WebSocket.OPEN;
}

function updateSend() {
  send.disabled = !canSend() || !prompt.value.trim();
}

function renderFeedback() {
  feedback.toggleAttribute('data-error', Boolean(submissionError));
  feedback.textContent = submissionError || (pending.size ? `Awaiting confirmation (${pending.size})` : '');
}

function renderMessage(message: View['messages'][number]) {
  const row = document.createElement('article');
  const avatar = document.createElement('span');
  const content = document.createElement('div');
  const heading = document.createElement('h2');
  const text = document.createElement('p');
  row.className = `message ${message.role}`;
  avatar.className = message.role === 'assistant' ? 'avatar atlas' : 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = { user: 'D', assistant: 'A', tool: '›_' }[message.role];
  heading.textContent = { user: message.author ?? 'Device', assistant: 'Atlas', tool: 'Tool' }[message.role];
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

function connect() {
  const url = new URL('/live', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(url);
  socket.addEventListener('open', () => { retryDelay = 400; });
  socket.addEventListener('message', event => {
    const message: ServerMessage = JSON.parse(event.data);
    switch (message.type) {
      case 'view': {
        const wasAvailable = available;
        available = true;
        renderView(message.view);
        if (!wasAvailable && canSend()) {
          for (const request of pending.values()) socket.send(JSON.stringify(request));
        }
        break;
      }
      case 'offline':
        available = false;
        renderStatus('offline');
        break;
      case 'ack':
        pending.delete(message.id);
        renderFeedback();
        break;
      case 'error': {
        const request = pending.get(message.id);
        if (request && !prompt.value) prompt.value = request.text;
        pending.delete(message.id);
        submissionError = message.message;
        updateSend();
        renderFeedback();
        break;
      }
    }
  });
  socket.addEventListener('close', () => {
    available = false;
    renderStatus('reconnecting');
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 5000);
  });
}

prompt.addEventListener('input', updateSend);
prompt.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!send.disabled) composer.requestSubmit();
});
composer.addEventListener('submit', event => {
  event.preventDefault();
  const text = prompt.value.trim();
  if (!canSend() || !text) return;
  const request: ClientMessage = { type: 'submit', id: crypto.randomUUID(), author, text };
  pending.set(request.id, request);
  socket.send(JSON.stringify(request));
  prompt.value = '';
  submissionError = '';
  updateSend();
  renderFeedback();
});

connect();
