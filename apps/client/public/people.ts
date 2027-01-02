import { setupCopy } from './copy.ts';

export type UserDevice = { id: string; name: string; lastActive: number; admin?: boolean; agents?: string[]; email?: string };
type User = { id: string; name: string; devices: UserDevice[] };
type People = { person: string; users: User[] };
type LinkCode = { code: string; expires: number };
type Api = <T>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type DeviceRow = { row: HTMLElement; update: (entry: UserDevice, canUnlink: boolean) => void; refresh: () => void };

let view: { refresh: () => void; refreshDevices: () => void; clear: () => void } | undefined;

export function clearPeople() {
  view?.clear();
  view = undefined;
}

export function refreshPeopleDevices() {
  view?.refreshDevices();
}

export function setupPeople(
  profile: { id: string; person: string }, api: Api,
  createDevice: (entry: UserDevice, unlink: (button: HTMLButtonElement) => void, revoke: () => void) => DeviceRow,
) {
  if (view) return view.refresh();
  const list = document.querySelector<HTMLElement>('#people')!;
  const template = document.querySelector<HTMLTemplateElement>('#user-card')!;
  const error = document.querySelector('#users-error')!;
  const refreshButton = document.querySelector<HTMLButtonElement>('#refresh-users')!;
  const tools = document.querySelector('#link-device')!;
  tools.innerHTML = `
    <details class="users-details">
      <summary>Link a device to your user</summary>
      <div class="people-fields">
        <div class="people-code">
          <button type="button" class="secondary" data-issue>Create link code</button>
          <input data-code readonly placeholder="Link code" aria-label="Link code" disabled>
          <button type="button" class="secondary" data-copy-code disabled aria-label="Copy link code">Copy</button>
        </div>
        <form class="people-code" method="post">
          <input name="code" placeholder="4-digit code" aria-label="4-digit code from your other device" required inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off">
          <button type="submit">Link this device</button>
        </form>
      </div>
      <p class="save-status people-status" role="status"></p>
    </details>`;

  const issue = tools.querySelector<HTMLButtonElement>('[data-issue]')!;
  const code = tools.querySelector<HTMLInputElement>('[data-code]')!;
  const copy = tools.querySelector<HTMLButtonElement>('[data-copy-code]')!;
  const linkForm = tools.querySelector('form')!;
  const linkInput = linkForm.querySelector('input')!;
  const linkButton = linkForm.querySelector('button')!;
  const status = tools.querySelector('.people-status')!;
  const groups = new Map<string, ReturnType<typeof createGroup>>();
  const devices = new Map<string, DeviceRow>();
  const controller = new AbortController();
  const { signal } = controller;
  const resetCopy = setupCopy(copy, () => { code.select(); return code.value; });
  let expiry = 0;
  let revision = 0;
  let current: People;

  function showCode(value = '', expires = 0) {
    clearTimeout(expiry);
    resetCopy();
    if (!value && (document.activeElement === code || document.activeElement === copy)) issue.focus({ preventScroll: true });
    code.value = value;
    code.disabled = copy.disabled = !value;
    if (value) expiry = window.setTimeout(() => showCode(), expires - Date.now());
  }

  function createGroup(id: string) {
    const card = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
    const name = card.querySelector('h3')!;
    const edit = card.querySelector<HTMLButtonElement>('.edit-user-name')!;
    const form = card.querySelector('form')!;
    const input = form.querySelector('input')!;
    const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const cancel = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
    const notice = form.querySelector('.save-status')!;
    let savedName: string;
    let editing = false;
    let saving = false;

    function updateSave() {
      save.ariaDisabled = String(saving || !input.value.trim() || input.value.trim() === savedName);
    }

    function update(value: string, own: boolean) {
      savedName = value;
      name.textContent = own ? `${value} (you)` : value;
      editing &&= own;
      edit.hidden = !own || editing;
      form.hidden = !editing;
      updateSave();
    }

    function close() {
      const focused = form.contains(document.activeElement);
      editing = false;
      update(savedName, current.person === id);
      if (focused && !edit.hidden) edit.focus({ preventScroll: true });
    }

    edit.onclick = () => {
      input.value = savedName;
      notice.textContent = '';
      editing = true;
      update(savedName, true);
      input.focus();
      input.select();
    };
    cancel.onclick = close;
    input.oninput = updateSave;
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.ariaDisabled === 'true') return;
      const submitted = input.value;
      saving = cancel.disabled = true;
      updateSave();
      notice.textContent = '';
      try {
        const { name } = await api<{ name: string }>('/api/people', { action: 'rename', person: id, name: submitted.trim() }, signal);
        if (signal.aborted || current.person !== id) return;
        revision++;
        current.users.find(user => user.id === id)!.name = name;
        update(name, true);
        if (input.value === submitted) close();
      } catch (error) {
        if (!signal.aborted) notice.textContent = (error as Error).message;
      } finally {
        saving = cancel.disabled = false;
        updateSave();
      }
    };
    return { card, update, rows: card.querySelector('ul')! };
  }

  function render(data: People) {
    if (profile.person !== data.person) {
      profile.person = data.person;
      showCode();
      list.dispatchEvent(new Event('peoplechange', { bubbles: true }));
    }
    current = data;
    const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
    const userIds = new Set(data.users.map(user => user.id));
    const deviceIds = new Set(data.users.flatMap(user => user.devices.map(device => device.id)));
    for (const [id, row] of devices) if (!deviceIds.has(id)) {
      row.row.remove();
      devices.delete(id);
    }
    for (const [id, group] of groups) if (!userIds.has(id)) {
      group.card.remove();
      groups.delete(id);
    }
    data.users.forEach((user, index) => {
      const group = groups.get(user.id) ?? createGroup(user.id);
      groups.set(user.id, group);
      group.update(user.name, user.id === data.person);
      if (list.children[index] !== group.card) list.insertBefore(group.card, list.children[index] ?? null);
      user.devices.forEach((entry, index) => {
        const row = devices.get(entry.id) ?? createDevice(entry, button => void unlink(entry.id, button), () => remove(entry.id));
        devices.set(entry.id, row);
        row.update(entry, user.id === data.person && entry.id !== profile.id);
        if (group.rows.children[index] !== row.row) group.rows.insertBefore(row.row, group.rows.children[index] ?? null);
      });
    });
    if (focused && focused !== document.activeElement) {
      (focused.isConnected && !focused.closest('[hidden]') ? focused : refreshButton).focus({ preventScroll: true });
    }
  }

  async function refresh() {
    const request = ++revision;
    try {
      const data = await api<People>('/api/people', undefined, signal);
      if (signal.aborted || request !== revision) return;
      error.textContent = '';
      render(data);
    } catch (failure) {
      if (!signal.aborted && request === revision) error.textContent = (failure as Error).message;
    }
  }

  function remove(id: string) {
    revision++;
    for (const user of current.users) user.devices = user.devices.filter(device => device.id !== id);
    current.users = current.users.filter(user => user.devices.length);
    render(current);
  }

  function linkStatus(text: string, failed = false) {
    status.toggleAttribute('data-error', failed);
    status.textContent = text;
  }

  async function act<T>(button: HTMLButtonElement, body: object, done: (data: T) => void, report: (message: string) => void) {
    if (button.ariaDisabled === 'true') return;
    button.ariaDisabled = 'true';
    report('');
    try {
      const data = await api<T>('/api/people', body, signal);
      if (!signal.aborted) done(data);
    } catch (error) {
      if (!signal.aborted) report((error as Error).message);
    } finally {
      button.removeAttribute('aria-disabled');
    }
  }

  function apply(data: People) {
    revision++;
    render(data);
    showCode();
  }

  function unlink(id: string, button: HTMLButtonElement) {
    return act<People>(button, { action: 'unlink', id }, apply, message => { error.textContent = message; });
  }

  refreshButton.addEventListener('click', () => void refresh(), { signal });
  issue.onclick = () => void act<LinkCode>(issue, { action: 'issue' }, result => showCode(result.code, result.expires), text => linkStatus(text, Boolean(text)));
  linkForm.onsubmit = event => {
    event.preventDefault();
    const submitted = linkInput.value;
    void act<People>(linkButton, { action: 'link', code: submitted.trim() }, data => {
      apply(data);
      if (linkInput.value === submitted) linkInput.value = '';
      linkStatus('Device linked');
    }, text => linkStatus(text, Boolean(text)));
  };

  view = {
    refresh: () => void refresh(),
    refreshDevices: () => { for (const row of devices.values()) row.refresh(); },
    clear: () => {
      controller.abort();
      clearTimeout(expiry);
      resetCopy();
      list.replaceChildren();
      tools.replaceChildren();
      error.textContent = '';
    },
  };
  view.refresh();
}
