import type { TerminalEvent } from '../../../packages/protocol/index.ts';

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

export function openTerminal(id: string, name: string) {
  const dialog = document.createElement('dialog');
  dialog.className = 'terminal';
  dialog.setAttribute('aria-labelledby', 'terminal-title');
  dialog.innerHTML = `
    <header><h3 id="terminal-title"></h3><button type="button" class="secondary">Close</button></header>
    <div class="terminal-screen" role="log" aria-label="Terminal output"></div>
    <textarea aria-label="Terminal input" autofocus autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false"></textarea>
    <div class="terminal-bar">
      <span role="status">Connecting…</span>
      <button type="button" class="secondary" disabled>Ctrl+C</button>
      <button type="button" class="secondary" disabled>Paste</button>
    </div>`;
  dialog.querySelector('h3')!.textContent = `Terminal · ${name}`;
  const [close, interrupt, paste] = dialog.querySelectorAll('button');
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
    if (!input.disabled) ended(event.reason || (event.code === 4003 ? 'Access denied' : 'Disconnected'));
  };

  // Echo comes from the PTY, so hidden password prompts stay hidden.
  input.oninput = event => {
    if ((event as InputEvent).isComposing) return;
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
  const dismiss = () => dialog.close();
  close.onclick = dismiss;
  window.addEventListener('pagehide', dismiss);
  window.addEventListener('popstate', dismiss);
  dialog.onclose = () => {
    socket.close();
    dialog.remove();
    window.removeEventListener('pagehide', dismiss);
    window.removeEventListener('popstate', dismiss);
  };
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
