import type { BrowserInput, DeviceControl, DeviceGesture, MouseInput, KeyInput, ViewerResponse } from '../../../packages/protocol/viewer.ts';

let dismissViewer: (() => void) | undefined;
const watching = 'Watching';

function browserControl(
  panel: HTMLElement,
  frame: HTMLCanvasElement,
  send: (event: MouseInput | KeyInput) => void,
  getSize: () => { width: number; height: number },
  report: (message: string, error?: boolean) => void,
) {
  const input = panel.querySelector('textarea')!;
  const [control, keyboard, paste] = panel.querySelectorAll<HTMLButtonElement>('.viewer-actions button');
  let active = false;
  let pointer: { id: number; touch: boolean; scrolling: boolean; x: number; y: number } | undefined;
  const keys = new Map<string, { key: string; code: string }>();
  // Leave one character for mobile keyboards that only report edits to non-empty fields.
  const marker = '\u200b';
  const resetInput = () => { input.value = marker; };
  const focus = () => input.focus({ preventScroll: true });
  const mouse = (eventType: MouseInput['eventType'], x: number, y: number, extra: Partial<MouseInput> = {}) => {
    const rect = frame.getBoundingClientRect();
    const { width, height } = getSize();
    send({
      type: 'input_mouse', eventType,
      x: Math.min(width - 1, Math.max(0, (x - rect.left) * width / rect.width)),
      y: Math.min(height - 1, Math.max(0, (y - rect.top) * height / rect.height)),
      ...extra,
    });
  };
  function click(eventType: 'mousePressed' | 'mouseReleased', x: number, y: number) {
    mouse(eventType, x, y, { button: 'left', clickCount: 1 });
  }
  function releasePointer() {
    if (!pointer) return;
    const { id, touch, x, y } = pointer;
    pointer = undefined;
    if (!touch) click('mouseReleased', x, y);
    if (frame.hasPointerCapture(id)) frame.releasePointerCapture(id);
  }
  function releaseKeys() {
    for (const key of keys.values()) send({ type: 'input_keyboard', eventType: 'keyUp', ...key });
    keys.clear();
    resetInput();
  }
  function setActive(next: boolean) {
    if (!next) {
      releasePointer();
      releaseKeys();
    }
    active = next;
    panel.toggleAttribute('data-control', active);
    control.setAttribute('aria-pressed', String(active));
    control.textContent = active ? 'Watch only' : 'Take control';
    input.disabled = keyboard.disabled = paste.disabled = !active;
  }
  const mode = () => report(active ? 'Control shared with agent' : watching);
  control.onclick = () => { setActive(!active); mode(); };
  keyboard.onclick = () => { mode(); focus(); };

  frame.onpointerdown = event => {
    if (!active || event.button !== 0 || pointer) return;
    event.preventDefault();
    const { pointerId: id, clientX: x, clientY: y } = event;
    const touch = event.pointerType === 'touch';
    pointer = { id, touch, scrolling: false, x, y };
    frame.setPointerCapture(id);
    if (!touch) {
      focus();
      click('mousePressed', x, y);
    }
  };
  frame.onpointermove = event => {
    if (!active || (pointer && event.pointerId !== pointer.id)) return;
    const { clientX: x, clientY: y } = event;
    if (pointer?.touch) {
      const dx = pointer.x - x;
      const dy = pointer.y - y;
      if (!pointer.scrolling && Math.hypot(dx, dy) < 8) return;
      pointer.scrolling = true;
      const rect = frame.getBoundingClientRect();
      const { width, height } = getSize();
      mouse('mouseWheel', x, y, { deltaX: dx * width / rect.width, deltaY: dy * height / rect.height });
    } else {
      if (event.pointerType === 'touch') return;
      mouse('mouseMoved', x, y, { button: pointer ? 'left' : 'none' });
    }
    if (pointer) Object.assign(pointer, { x, y });
  };
  frame.onpointerup = event => {
    if (!pointer || event.pointerId !== pointer.id) return;
    const { clientX: x, clientY: y } = event;
    if (pointer.touch && !pointer.scrolling) {
      click('mousePressed', x, y);
      click('mouseReleased', x, y);
    }
    Object.assign(pointer, { x, y });
    releasePointer();
  };
  frame.onpointercancel = frame.onlostpointercapture = event => {
    if (pointer?.id === event.pointerId) releasePointer();
  };
  frame.addEventListener('wheel', event => {
    if (!active) return;
    event.preventDefault();
    const { height } = getSize();
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 :
      event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? height : 1;
    mouse('mouseWheel', event.clientX, event.clientY, { deltaX: event.deltaX * unit, deltaY: event.deltaY * unit });
  }, { passive: false });

  const modifiers = (event: KeyboardEvent) =>
    (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
  input.onkeydown = event => {
    const { key, code } = event;
    if (!active || event.isComposing || ['Escape', 'Tab', 'Dead', 'Process', 'Unidentified'].includes(key)) return;
    // Keep the native paste shortcut. Text input also covers mobile keyboards and IME.
    const shortcut = (event.ctrlKey || event.metaKey) && !event.getModifierState('AltGraph');
    if (shortcut && key.toLowerCase() === 'v') return;
    if (key.length !== 1 || shortcut) event.preventDefault();
    keys.set(code || key, { key, code });
    send({ type: 'input_keyboard', eventType: 'keyDown', key, code, modifiers: modifiers(event) });
  };
  input.onkeyup = event => {
    if (!keys.delete(event.code || event.key)) return;
    send({ type: 'input_keyboard', eventType: 'keyUp', key: event.key, code: event.code, modifiers: modifiers(event) });
  };
  function sendText(text: string) {
    if (!active) return;
    // The guest protocol takes one character per char event.
    for (const char of text) send({ type: 'input_keyboard', eventType: 'char', text: char });
  }
  function flushInput() {
    sendText(input.value.replace(/^\u200b/, ''));
    resetInput();
  }
  input.oninput = event => {
    const { isComposing, inputType } = event as InputEvent;
    if (!active || isComposing) return;
    const key = inputType === 'deleteContentBackward' ? 'Backspace' : inputType === 'insertLineBreak' ? 'Enter' : '';
    if (key) {
      send({ type: 'input_keyboard', eventType: 'keyDown', key, code: key });
      send({ type: 'input_keyboard', eventType: 'keyUp', key, code: key });
      resetInput();
    } else flushInput();
  };
  input.addEventListener('compositionend', () => requestAnimationFrame(flushInput));
  input.onblur = releaseKeys;
  panel.onpaste = event => {
    if (!active) return;
    event.preventDefault();
    sendText(event.clipboardData!.getData('text/plain'));
    mode();
    focus();
  };
  paste.onclick = async () => {
    focus();
    try {
      sendText(await navigator.clipboard.readText());
      if (active) mode();
    } catch {
      if (active) report('Use the keyboard paste shortcut', true);
    }
  };
  resetInput();
  return (available: boolean) => {
    control.disabled = !available;
    if (!available) setActive(false);
  };
}

function deviceControl(
  panel: HTMLElement,
  frame: HTMLCanvasElement,
  send: (message: DeviceControl | DeviceGesture) => void,
  report: (message: string, error?: boolean) => void,
) {
  const control = panel.querySelector<HTMLButtonElement>('.viewer-actions button')!;
  let active = false;
  let pending = false;
  let pointer: {
    id: number; clientX: number; clientY: number;
    start: { x: number; y: number; width: number; height: number };
  } | undefined;
  function point(clientX: number, clientY: number) {
    const rect = frame.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = (n: number, origin: number, size: number) => Math.min(1, Math.max(0, (n - origin) / size));
    return { x: scale(clientX, rect.left, rect.width), y: scale(clientY, rect.top, rect.height) };
  }
  function release() {
    const id = pointer?.id;
    pointer = undefined;
    if (id !== undefined && frame.hasPointerCapture(id)) frame.releasePointerCapture(id);
  }
  function setActive(next: boolean) {
    if (next === active) return;
    active = next;
    pending = false;
    if (!next) release();
    panel.toggleAttribute('data-control', next);
    control.setAttribute('aria-pressed', String(next));
    control.textContent = next ? 'Watch only' : 'Take control';
    send({ type: 'deviceControl', enabled: next });
  }
  control.onclick = () => {
    setActive(!active);
    report(active ? 'Control shared with agent' : 'Read-only');
  };
  frame.onpointerdown = event => {
    if (!active || pending || pointer || event.button !== 0 || !event.isPrimary) return;
    const { clientX, clientY, pointerId } = event;
    const at = point(clientX, clientY);
    if (!at) return;
    event.preventDefault();
    pointer = { id: pointerId, clientX, clientY, start: { ...at, width: frame.width, height: frame.height } };
    frame.setPointerCapture(pointerId);
  };
  frame.onpointerup = event => {
    if (!pointer || pointer.id !== event.pointerId) return;
    const { clientX, clientY, start } = pointer;
    release();
    if (start.width !== frame.width || start.height !== frame.height) return;
    const end = point(event.clientX, event.clientY);
    if (!end) return;
    pending = true;
    if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < 8) send({ type: 'deviceTap', ...start });
    else send({ type: 'deviceSwipe', ...start, endX: end.x, endY: end.y });
  };
  frame.onpointercancel = frame.onlostpointercapture = event => {
    if (pointer?.id === event.pointerId) release();
  };
  return {
    available(available: boolean) {
      control.disabled = !available;
      if (!available) setActive(false);
    },
    result(error?: string) {
      pending = false;
      if (!active) return;
      if (error) setActive(false);
      report(error || 'Control shared with agent', !!error);
    },
  };
}

type ViewerKind = 'browser' | 'device';

function connectViewer(panel: HTMLElement, id: string, kind: ViewerKind) {
  const label = kind === 'browser' ? 'Browser' : 'Device';
  panel.insertAdjacentHTML('beforeend', `
    <div class="viewer-screen"><canvas role="img" aria-label="${label} view" hidden></canvas></div>
    <footer>
      <span role="status">Connecting…</span>
      <div class="viewer-actions">
        <button type="button" class="secondary" aria-pressed="false" disabled>Take control</button>
        ${kind === 'browser' ? `<button type="button" class="secondary viewer-keyboard" disabled>Keyboard</button>
        <button type="button" class="secondary" disabled>Paste</button>` : ''}
      </div>
    </footer>
    ${kind === 'browser' ? '<textarea aria-label="Guest keyboard input" tabindex="-1" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" disabled></textarea>' : ''}`);
  const status = panel.querySelector<HTMLElement>('[role="status"]')!;
  const frame = panel.querySelector('canvas')!;
  const context = frame.getContext('2d')!;
  const socket = new WebSocket(`/viewer/${kind}/${encodeURIComponent(id)}`);
  let ended = false;
  let disposed = false;
  let frameFailed = false;
  let hasDeviceControl = false;
  let size = { width: 0, height: 0 };
  const report = (message: string, error = false) => {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  };
  function send(event: BrowserInput | DeviceControl | DeviceGesture) {
    if (!disposed && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
  }
  const enableBrowser = kind === 'browser' ? browserControl(panel, frame, send, () => size, report) : undefined;
  const android = kind === 'device' ? deviceControl(panel, frame, send, report) : undefined;
  function disableInput() {
    enableBrowser?.(false);
    android?.available(false);
  }
  function end(message: string, error = false) {
    if (disposed || ended) return;
    disableInput();
    ended = true;
    report(message, error);
    socket.close();
  }
  socket.onopen = () => { if (!disposed) report('Waiting for a frame…'); };
  socket.onmessage = async event => {
    if (disposed || ended) return;
    const message: ViewerResponse = JSON.parse(event.data);
    if (message.type === 'viewerExit') return end(message.error || 'Viewer ended', !!message.error);
    if (message.type === 'viewerGesture') return android?.result(message.error);
    if (message.type !== 'viewerFrame') return;
    let image: ImageBitmap;
    try {
      const binary = atob(message.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
      image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    } catch {
      if (!disposed && !ended) {
        frameFailed = true;
        android?.available(false);
        report('Cannot display frame', true);
        send({ type: 'ack' });
      }
      return;
    }
    if (!disposed && !ended) {
      const first = frame.hidden;
      if (first || frame.width !== image.width || frame.height !== image.height) {
        frame.width = image.width;
        frame.height = image.height;
        context.globalCompositeOperation = 'copy';
        frame.style.setProperty('--viewer-ratio', String(image.width / image.height));
      }
      context.drawImage(image, 0, 0);
      size = { width: message.width || image.width, height: message.height || image.height };
      frame.hidden = false;
      if (first) enableBrowser?.(true);
      const available = message.deviceControl === true;
      android?.available(available);
      if (first || frameFailed || hasDeviceControl !== available) {
        report(panel.hasAttribute('data-control') ? 'Control shared with agent' : kind === 'device' ? 'Read-only' : watching);
        frameFailed = false;
      }
      hasDeviceControl = available;
      // Background tabs stop requesting frames until the viewer is visible again.
      requestAnimationFrame(() => send({ type: 'ack' }));
    }
    image.close();
  };
  socket.onerror = () => end(frame.hidden ? 'Cannot connect to viewer' : 'Viewer connection failed', true);
  socket.onclose = event => end(event.reason || (event.code === 4003 ? 'Access denied' : 'Viewer disconnected'), true);

  return () => {
    disableInput();
    disposed = true;
    socket.close();
  };
}

export function mountViewer(host: HTMLElement, id: string, kind: ViewerKind) {
  const panel = document.createElement('div');
  panel.className = 'viewer viewer-embedded';
  host.append(panel);
  const disconnect = connectViewer(panel, id, kind);
  return () => {
    disconnect();
    panel.remove();
  };
}

export function openViewer(id: string, name: string, kind: ViewerKind): HTMLDialogElement {
  dismissViewer?.();
  const dialog = document.createElement('dialog');
  dialog.className = kind === 'browser' ? 'viewer viewer-browser' : 'viewer';
  dialog.setAttribute('aria-labelledby', 'viewer-title');
  dialog.innerHTML = '<header><h3 id="viewer-title"></h3><button type="button" class="secondary" autofocus>Close</button></header>';
  const label = kind === 'browser' ? 'Browser' : 'Device';
  dialog.querySelector('h3')!.textContent = `${label} · ${name}`;
  const close = dialog.querySelector('button')!;
  const disconnect = connectViewer(dialog, id, kind);

  // The software keyboard can shrink only the visual viewport, not the layout viewport.
  const viewport = window.visualViewport;
  function fit() {
    dialog.style.setProperty('--viewer-viewport', `${viewport!.height}px`);
    dialog.style.setProperty('--viewer-top', `${viewport!.offsetTop}px`);
  }
  function dismiss() {
    dialog.onclose = null;
    disconnect();
    if (dialog.open) dialog.close();
    dialog.remove();
    viewport?.removeEventListener('resize', fit);
    viewport?.removeEventListener('scroll', fit);
    window.removeEventListener('pagehide', dismiss);
    window.removeEventListener('popstate', dismiss);
    if (dismissViewer === dismiss) dismissViewer = undefined;
  }
  close.onclick = dialog.onclose = dismiss;
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  window.addEventListener('pagehide', dismiss);
  window.addEventListener('popstate', dismiss);
  if (viewport) {
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
  }
  dismissViewer = dismiss;
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
