import type { Agent, TerminalEvent } from '../../../packages/protocol/index.ts';

type TerminalAgent = Pick<Agent, 'id' | 'name'>;
const arrowKeys = new Map([
  ['ArrowUp', '\x1b[A'], ['ArrowDown', '\x1b[B'], ['ArrowRight', '\x1b[C'], ['ArrowLeft', '\x1b[D'],
]);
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

function terminalOutput(screen: HTMLElement, reply: (data: string) => void) {
  // Match the runner PTY. Report its cursor without moving the browser scrollback.
  const cols = 4000;
  const rows = 24;
  const visible: HTMLElement[] = [];
  const cursor = document.createElement('span');
  cursor.className = 'terminal-cursor';
  cursor.setAttribute('aria-hidden', 'true');
  let line: string[] = [];
  let drawn = '';
  let cursorColumn = -1;
  let column = 0;
  let cursorRow = 0;
  let saved = [0, 0];
  let escape = '';
  let params = '';
  let inputRow: HTMLElement | null | undefined;

  function paint() {
    const text = line.join('');
    if (text === drawn) return;
    renderLine(visible[cursorRow], text);
    drawn = text;
  }

  function moveTo(index: number) {
    paint();
    if (index === rows) {
      visible.shift();
      index--;
    }
    cursorRow = index;
    drawn = visible[index]?.textContent ?? '';
    line = Array.from(drawn);
  }

  function ensureRow() {
    while (visible.length <= cursorRow) {
      const row = document.createElement('div');
      visible.push(row);
      screen.append(row);
    }
  }
  function paintCursor() {
    const row = visible[cursorRow];
    if (cursorColumn === column && row.contains(cursor)) return;
    const previous = cursor.parentNode;
    cursor.remove();
    previous?.normalize();
    cursorColumn = column;
    cursor.style.marginInlineStart = column > line.length ? `${column - line.length}ch` : '';
    const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let offset = line.slice(0, column).join('').length;
    for (let node = text.nextNode() as Text | null; node; node = text.nextNode() as Text | null) {
      if (offset < node.length) {
        node.splitText(offset).before(cursor);
        return;
      }
      offset -= node.length;
    }
    row.append(cursor);
  }
  ensureRow();

  function control(char: string) {
    if (params === '?2004' && (char === 'h' || char === 'l')) {
      ensureRow();
      inputRow = char === 'h' ? visible[cursorRow] : null;
    }
    if (!/^\d*(;\d*)?$/.test(params)) return;
    const [first, second] = params.split(';').map(Number);
    const count = first || 1;
    if (char === 'n' && params === '6') {
      // Survey waits for this reply before it reads hidden input.
      reply(`\x1b[${cursorRow + 1};${Math.min(column + 1, cols)}R`);
    } else if (char === 'H' || char === 'f') {
      moveTo(Math.min(count, rows) - 1);
      column = Math.min(second || 1, cols) - 1;
    } else if (char === 'A') moveTo(Math.max(0, cursorRow - count));
    else if (char === 'B') moveTo(Math.min(rows - 1, cursorRow + count));
    else if (char === 'C') column = Math.min(cols - 1, column + count);
    else if (char === 'D') column = Math.max(0, column - count);
    else if (char === 'G') column = Math.min(count, cols) - 1;
    else if (char === 'J' && first === 0) {
      // Readline clears from home before it redraws on Ctrl+L.
      ensureRow();
      line.length = Math.min(column, line.length);
      for (const row of visible.splice(cursorRow + 1)) row.remove();
      if (inputRow) inputRow = visible[cursorRow];
    } else if (char === 'K') {
      if (first === 0) line.length = Math.min(column, line.length);
      else if (first === 1) line.fill(' ', 0, column + 1);
      else if (first === 2) line.length = 0;
    }
  }

  function receive(data: string) {
    const follow = screen.scrollHeight - screen.scrollTop - screen.clientHeight < 32;
    for (const char of data) {
      // A control sequence, URL or CRLF can span multiple socket frames.
      if (escape === 'start') {
        escape = char === '[' ? 'csi' : char === ']' ? 'osc' : '';
        if (char === '7') saved = [cursorRow, column];
        else if (char === '8') { moveTo(saved[0]); column = saved[1]; }
      } else if (escape === 'csi') {
        if (/[@-~]/.test(char) || char === '\x1b') {
          control(char);
          params = '';
          escape = char === '\x1b' ? 'start' : '';
        } else if (params.length < 32) params += char;
      } else if (escape === 'osc') {
        if (char === '\x07' || char === '\x1b') escape = char === '\x1b' ? 'start' : '';
      } else if (char === '\x1b') escape = 'start';
      else if (char === '\r') column = 0;
      else if (char === '\b') column = Math.max(0, column - 1);
      else if (char === '\n') {
        moveTo(cursorRow + 1);
        ensureRow();
        column = 0;
      } else if (char === '\t' || char >= ' ') {
        if (!visible[cursorRow]) ensureRow();
        while (line.length < column) line.push(' ');
        line[column++] = char;
      }
    }
    ensureRow();
    paint();
    paintCursor();
    while (screen.childElementCount > 1000) screen.firstElementChild!.remove();
    if (follow) screen.scrollTop = screen.scrollHeight;
  }
  return {
    receive,
    get bracketedPaste() { return !!inputRow; },
    atPrompt() {
      const row = visible[cursorRow];
      // An identical line inside a multiline Readline draft is not the prompt.
      return !escape && (inputRow === undefined || inputRow === row) && row === screen.lastElementChild &&
        drawn === 'agent$ ' && column === drawn.length;
    },
  };
}

function connectTerminal(id: string, panel: HTMLElement, active: () => boolean, onAccessLost?: () => void) {
  const interrupt = panel.querySelector<HTMLButtonElement>('[data-interrupt]')!;
  const paste = panel.querySelector<HTMLButtonElement>('[data-paste]')!;
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  const input = panel.querySelector('textarea')!;
  const screen = panel.querySelector<HTMLElement>('.terminal-screen')!;
  const socket = new WebSocket(`/terminal/${encodeURIComponent(id)}`);
  function write(data: string) {
    if (socket.readyState === WebSocket.OPEN && !paste.disabled) socket.send(data);
  }
  const output = terminalOutput(screen, write);
  const focus = () => input.focus({ preventScroll: true });
  function send(data: string) {
    if (!data || !active() || paste.disabled) return;
    if (new TextEncoder().encode(data).length > 65536) {
      status.textContent = 'Paste exceeds 64 KiB';
      return;
    }
    status.textContent = 'Connected';
    write(data);
  }
  function ended(message: string) {
    status.textContent = message;
    input.disabled = paste.disabled = interrupt.disabled = true;
    panel.removeAttribute('data-connected');
  }
  socket.onmessage = event => {
    const message: TerminalEvent = JSON.parse(event.data);
    if (message.type === 'output') output.receive(message.data);
    else if (message.type === 'exit') ended(message.error || 'Session ended');
    else {
      status.textContent = 'Connected';
      paste.disabled = interrupt.disabled = false;
      panel.toggleAttribute('data-connected', true);
    }
  };
  socket.onclose = event => {
    if (onAccessLost && (event.code === 4001 || event.code === 4003)) onAccessLost();
    else if (!input.disabled) ended(event.reason || (event.code === 4003 ? 'Access denied' : 'Disconnected'));
  };

  // Echo comes from the PTY, so hidden password prompts stay hidden.
  input.oninput = event => {
    if ((event as InputEvent).isComposing || !active()) return;
    send(input.value);
    input.value = '';
  };
  input.onkeydown = event => {
    if (event.isComposing || event.metaKey || event.altKey) return;
    if (event.ctrlKey && (event.shiftKey || event.key === 'v' || (event.key === 'c' && window.getSelection()?.toString()))) return;
    const key = event.ctrlKey && /^[a-z]$/i.test(event.key)
      ? String.fromCharCode(event.key.toUpperCase().charCodeAt(0) - 64)
      : event.key === 'Enter' ? '\r' : event.key === 'Backspace' ? '\x7f'
      : !event.ctrlKey && !event.shiftKey ? arrowKeys.get(event.key) : undefined;
    if (key) { event.preventDefault(); send(key); }
  };
  input.onbeforeinput = event => {
    if (event.inputType === 'deleteContentBackward' || event.inputType === 'insertLineBreak') {
      event.preventDefault();
      send(event.inputType === 'deleteContentBackward' ? '\x7f' : '\r');
    }
  };
  function pasteText(text: string) {
    text = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    if (!text) return;
    if (output.bracketedPaste && /[^\P{Cc}\t\n]/u.test(text)) {
      status.textContent = 'Paste contains control characters';
      return;
    }
    send(output.bracketedPaste ? `\x1b[200~${text}\x1b[201~` : text);
  }
  panel.onpaste = event => {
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
  function disconnect() {
    socket.onmessage = socket.onclose = null;
    socket.close();
  }
  function run(command: string) {
    // Do not append a proposal to a partially typed command or a running program's input.
    if (!active() || paste.disabled || socket.readyState !== WebSocket.OPEN || !output.atPrompt() ||
        !command.trim() || command.length > 4000 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command)) return false;
    send(command + '\r');
    focus();
    return true;
  }
  return { disconnect, focus, input, run };
}

export function mountTerminal(host: HTMLElement, id: string) {
  const contents = template.content.cloneNode(true) as DocumentFragment;
  const panel = document.createElement('div');
  panel.className = 'terminal terminal-embedded';
  panel.append(...contents.querySelector('dialog')!.children);
  panel.querySelector('header')!.remove();
  panel.querySelector('textarea')!.removeAttribute('autofocus');
  host.append(panel);
  const { disconnect, run } = connectTerminal(id, panel, () => !host.inert);
  return Object.assign(() => {
    disconnect();
    panel.remove();
  }, { run });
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
  const { disconnect, focus, input } = connectTerminal(id, dialog, () => dialog.open, chat ? dismiss : undefined);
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
    disconnect();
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
