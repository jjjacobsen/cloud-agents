const storageKey = 'cloud-agents-keybindings';
const legacyKey = 'cloud-agents-voice-shortcut';
const actions = ['record', 'send', 'next', 'previous'] as const;
type Action = typeof actions[number];
type Bindings = Record<Action, string>;

const defaults: Bindings = {
  record: 'Ctrl+Space',
  send: 'Ctrl+Shift+Space',
  next: 'Alt+J',
  previous: 'Alt+K',
};
const labels = { record: 'Record', send: 'Send', next: 'Next agent', previous: 'Previous agent' };

let bindings: Bindings | undefined;
let stopCapture: (() => void) | undefined;

function currentBindings(): Bindings {
  if (bindings) return bindings;
  const saved = localStorage.getItem(storageKey);
  if (saved !== null) return bindings = JSON.parse(saved) as Bindings;
  bindings = { ...defaults };
  const record = localStorage.getItem(legacyKey);
  if (record !== null) {
    bindings.record = record;
    for (const action of actions) {
      if (action !== 'record' && bindings[action] === record) bindings[action] = '';
    }
  }
  return bindings;
}

function save(next: Bindings) {
  localStorage.setItem(storageKey, JSON.stringify(next));
  bindings = next;
}

function shortcutFor(event: KeyboardEvent): string {
  const { ctrlKey, altKey, shiftKey, metaKey } = event;
  if (!(ctrlKey || altKey || metaKey) || event.isComposing || event.getModifierState('AltGraph')) return '';
  const key = event.key === ' ' || event.code === 'Space' ? 'Space' : /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code)?.[1]
    ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  if (!/^(?:[A-Z0-9]|Space|Enter|Escape|F(?:[1-9]|1\d|2[0-4])|Arrow(?:Up|Down|Left|Right))$/.test(key)) return '';
  return [ctrlKey && 'Ctrl', altKey && 'Alt', shiftKey && 'Shift', metaKey && 'Meta', key].filter(Boolean).join('+');
}

export function bindingFor(event: KeyboardEvent): Action | undefined {
  if (stopCapture || event.defaultPrevented) return;
  const shortcut = shortcutFor(event);
  if (shortcut) return actions.find(action => currentBindings()[action] === shortcut);
}

function button(className: string, text: string) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = `secondary ${className}`;
  element.textContent = text;
  return element;
}

export function setupKeybindings() {
  const card = document.querySelector('#keybindings')!;
  const rows = actions.map(action => {
    const row = document.createElement('div');
    row.className = 'keybindings-row';
    const label = document.createElement('span');
    label.className = 'keybindings-label';
    label.textContent = labels[action];
    const value = document.createElement('span');
    value.className = 'keybindings-value';
    value.id = `keybindings-${action}-value`;
    value.setAttribute('role', 'status');
    const controls = document.createElement('div');
    controls.className = 'keybindings-actions';
    const edit = button('keybindings-edit', 'Edit');
    edit.setAttribute('aria-label', `Edit ${labels[action]} shortcut`);
    edit.setAttribute('aria-describedby', value.id);
    const clear = button('keybindings-clear', 'Clear');
    clear.setAttribute('aria-label', `Clear ${labels[action]} shortcut`);
    controls.append(edit, clear);
    row.append(label, value, controls);

    function show(text: string) {
      value.textContent = value.title = text;
    }
    function render() {
      edit.setAttribute('aria-pressed', 'false');
      show(currentBindings()[action] || 'Not set');
    }
    function stop() {
      stopCapture = undefined;
      render();
    }

    edit.onclick = () => {
      if (stopCapture === stop) return stop();
      stopCapture?.();
      edit.focus({ preventScroll: true });
      stopCapture = stop;
      edit.setAttribute('aria-pressed', 'true');
      show('Press a shortcut');
    };
    edit.onblur = () => {
      if (stopCapture === stop) stop();
    };
    edit.onkeydown = event => {
      if (stopCapture !== stop || event.key === 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape' && !(event.ctrlKey || event.altKey || event.metaKey)) return stop();
      if (event.repeat) return;
      const shortcut = shortcutFor(event);
      if (!shortcut) {
        if (!(event.ctrlKey || event.altKey || event.metaKey)) show('Use Ctrl, Alt or Meta');
        return;
      }
      const conflict = actions.find(other => other !== action && currentBindings()[other] === shortcut);
      if (conflict) return show(`Used by ${labels[conflict]}`);
      save({ ...currentBindings(), [action]: shortcut });
      stop();
    };
    clear.onclick = () => {
      save({ ...currentBindings(), [action]: '' });
      stopCapture?.();
      render();
    };
    render();
    return { row, render };
  });

  const reset = button('keybindings-reset', 'Reset defaults');
  reset.onclick = () => {
    stopCapture?.();
    save({ ...defaults });
    for (const { render } of rows) render();
  };
  card.replaceChildren(...rows.map(({ row }) => row), reset);
}
