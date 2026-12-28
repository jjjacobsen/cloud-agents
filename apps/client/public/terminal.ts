import type { Agent, TerminalEvent } from '../../../packages/protocol/index.ts';

type TerminalAgent = Pick<Agent, 'id' | 'name'>;
const template = document.querySelector<HTMLTemplateElement>('#terminal-template')!;
const restore = document.querySelector<HTMLButtonElement>('#restore-terminal')!;
const restoreName = restore.querySelector('span')!;
const chatTerminals = new Map<string, ReturnType<typeof createTerminal>>();
let chatAgent: TerminalAgent | undefined;

function updateRestore() {
  const terminal = chatAgent && chatTerminals.get(chatAgent.id);
  restore.hidden = !terminal?.dialog.inert;
  if (chatAgent && restoreName.textContent !== chatAgent.name) {
    restoreName.textContent = chatAgent.name;
    restore.title = `Restore terminal · ${chatAgent.name}`;
  }
}

restore.onclick = () => {
  if (chatAgent) chatTerminals.get(chatAgent.id)?.show();
};

export function syncChatTerminals(agent: TerminalAgent | undefined, agents: readonly TerminalAgent[]) {
  chatAgent = agent;
  for (const [id, terminal] of chatTerminals) {
    const owner = agents.find(agent => agent.id === id);
    if (!owner) terminal.dismiss();
    else {
      terminal.rename(owner.name);
      if (id !== chatAgent?.id) terminal.minimize();
    }
  }
  updateRestore();
}

export function openChatTerminal(id: string, name: string) {
  if (id !== chatAgent?.id) return;
  let terminal = chatTerminals.get(id);
  if (!terminal) {
    terminal = createTerminal(id, name, true);
    chatTerminals.set(id, terminal);
  }
  terminal.show();
}

export function openTerminal(id: string, name: string) {
  const terminal = createTerminal(id, name);
  terminal.show();
  return terminal.dialog;
}

// Link only literal web URLs. Never interpret shell output as markup or terminal hyperlinks.
function renderLine(row: HTMLElement, text: string) {
  row.replaceChildren();
  let start = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    const url = match[0].replace(/[.,;:!?)\]]+$/, '');
    if (!URL.canParse(url)) continue;
    const link = document.createElement('a');
    link.href = link.textContent = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    row.append(text.slice(start, match.index), link);
    start = match.index + url.length;
  }
  row.append(text.slice(start));
}

function terminalOutput(screen: HTMLElement) {
  let row = document.createElement('div');
  screen.append(row);
  let line = '';
  let escape = '';
  let carriageReturn = false;
  return (data: string) => {
    const follow = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 32;
    for (const char of data) {
      // A control sequence, URL or CRLF can span multiple socket frames.
      if (escape) {
        if (escape === 'start') escape = char === '[' ? 'csi' : char === ']' ? 'osc' : '';
        else if (escape === 'csi' ? /[@-~]/.test(char) : char === '\x07' || char === '\x1b') {
          escape = char === '\x1b' ? 'start' : '';
        }
        continue;
      }
      if (char === '\x1b') { escape = 'start'; continue; }
      if (char === '\r') { carriageReturn = true; continue; }
      if (char === '\n') {
        renderLine(row, line);
        row = document.createElement('div');
        screen.append(row);
        line = '';
      } else {
        if (carriageReturn) line = '';
        if (char === '\b') line = line.slice(0, -1);
        else if (char === '\t' || char >= ' ') line += char;
      }
      carriageReturn = false;
    }
    renderLine(row, line);
    while (screen.childElementCount > 1000) screen.firstElementChild!.remove();
    if (follow) screen.scrollTop = screen.scrollHeight;
  };
}

function createTerminal(id: string, name: string, chat = false) {
  const dialog = template.content.querySelector('dialog')!.cloneNode(true) as HTMLDialogElement;
  const heading = dialog.querySelector('h3')!;
  function rename(name: string) {
    const title = `Terminal · ${name}`;
    if (heading.textContent !== title) {
      heading.textContent = title;
      dialog.setAttribute('aria-label', title);
    }
  }
  rename(name);
  const minimizeButton = dialog.querySelector<HTMLButtonElement>('[data-minimize]')!;
  minimizeButton.hidden = !chat;
  const close = dialog.querySelector<HTMLButtonElement>('[data-close]')!;
  const interrupt = dialog.querySelector<HTMLButtonElement>('[data-interrupt]')!;
  const paste = dialog.querySelector<HTMLButtonElement>('[data-paste]')!;
  const status = dialog.querySelector<HTMLElement>('[role="status"]')!;
  const input = dialog.querySelector('textarea')!;
  const screen = dialog.querySelector<HTMLElement>('.terminal-screen')!;
  const output = terminalOutput(screen);
  const socket = new WebSocket(`/terminal/${encodeURIComponent(id)}`);
  const focus = () => input.focus({ preventScroll: true });
  function send(data: string) {
    if (!data || !dialog.open || socket.readyState !== WebSocket.OPEN || paste.disabled) return;
    if (new TextEncoder().encode(data).length > 65536) {
      status.textContent = 'Paste exceeds 64 KiB';
      return;
    }
    status.textContent = 'Connected';
    socket.send(data);
  }
  function ended(message: string) {
    status.textContent = message;
    input.disabled = paste.disabled = interrupt.disabled = true;
    dialog.removeAttribute('data-connected');
  }
  socket.onmessage = event => {
    const message: TerminalEvent = JSON.parse(event.data);
    if (message.type === 'output') output(message.data);
    else if (message.type === 'exit') ended(message.error || 'Session ended');
    else {
      status.textContent = 'Connected';
      paste.disabled = interrupt.disabled = false;
      dialog.toggleAttribute('data-connected', true);
    }
  };
  socket.onclose = event => {
    if (chat && (event.code === 4001 || event.code === 4003)) dismiss();
    else if (!input.disabled) ended(event.reason || (event.code === 4003 ? 'Access denied' : 'Disconnected'));
  };

  // Echo comes from the PTY, so hidden password prompts stay hidden.
  input.oninput = event => {
    if ((event as InputEvent).isComposing || !dialog.open) return;
    send(input.value);
    input.value = '';
  };
  input.onkeydown = event => {
    if (event.isComposing || event.metaKey || event.altKey) return;
    if (event.ctrlKey && (event.shiftKey || event.key === 'v' || (event.key === 'c' && window.getSelection()?.toString()))) return;
    const key = event.ctrlKey && /^[a-z]$/i.test(event.key)
      ? String.fromCharCode(event.key.toUpperCase().charCodeAt(0) - 64)
      : event.key === 'Enter' ? '\r' : event.key === 'Backspace' ? '\x7f' : '';
    if (key) { event.preventDefault(); send(key); }
  };
  input.onbeforeinput = event => {
    if (event.inputType === 'deleteContentBackward' || event.inputType === 'insertLineBreak') {
      event.preventDefault();
      send(event.inputType === 'deleteContentBackward' ? '\x7f' : '\r');
    }
  };
  function pasteText(text: string) {
    send(text.replace(/\r\n?/g, '\n').replace(/\n+$/, ''));
  }
  dialog.onpaste = event => {
    event.preventDefault();
    pasteText(event.clipboardData!.getData('text/plain'));
    focus();
  };
  paste.onclick = async () => {
    focus();
    try { pasteText(await navigator.clipboard.readText()); }
    catch { status.textContent = 'Use the keyboard paste shortcut'; }
  };
  interrupt.onclick = () => { send('\x03'); focus(); };
  screen.onclick = event => {
    if (!(event.target as Element).closest('a') && !window.getSelection()?.toString()) focus();
  };
  function minimize() {
    if (!dialog.open) return;
    // Keep the scroll box laid out while the dialog is out of the top layer.
    dialog.inert = true;
    dialog.close();
    updateRestore();
  }
  function show() {
    if (dialog.open) return;
    dialog.showModal();
    dialog.inert = false;
    if (input.disabled) close.focus({ preventScroll: true });
    else focus();
    if (chat) updateRestore();
  }
  const onPopState = chat ? minimize : dismiss;
  function dismiss() {
    dialog.onclose = null;
    socket.onclose = null;
    socket.close();
    dialog.close();
    dialog.remove();
    window.removeEventListener('pagehide', dismiss);
    window.removeEventListener('popstate', onPopState);
    if (chat) {
      chatTerminals.delete(id);
      updateRestore();
    }
  }
  minimizeButton.onclick = () => {
    minimize();
    restore.focus({ preventScroll: true });
  };
  close.onclick = dismiss;
  dialog.oncancel = event => {
    event.preventDefault();
    dismiss();
  };
  dialog.onclose = () => {
    if (!dialog.open && !dialog.inert) dismiss();
  };
  window.addEventListener('pagehide', dismiss);
  window.addEventListener('popstate', onPopState);
  document.body.append(dialog);
  return { dialog, dismiss, minimize, rename, show };
}
