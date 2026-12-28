type Backup = { file: string; version: string; id: string; name: string; host: string; created: string; bytes: number; canRestore: boolean; reason?: string; existing: boolean };
type Operation = { id: string; name: string; action: 'backup' | 'restore' | 'start'; error?: string; done?: boolean };
type Backups = { directory: string; backups: Backup[]; operations: Operation[] };

const timeout = 10_000;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const size = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const progress = { backup: ['Backing up…', 'Backup complete'], restore: ['Restoring…', 'Restore complete'], start: ['Starting…', 'VM started'] };
let refreshBackups: (() => Promise<void>) | undefined;

export function setupBackups() {
  void (refreshBackups ??= mountBackups())();
}

function fileSize(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${size.format(bytes)} ${units[unit]}`;
}

function status(element: HTMLElement, message: string, error = false) {
  element.toggleAttribute('data-error', error);
  if (element.textContent !== message) element.textContent = message;
}

function mountBackups() {
  const mount = document.querySelector<HTMLElement>('#backups')!;
  mount.innerHTML = `
    <section class="settings-card backup-storage" aria-label="Backup storage">
      <p>Each VM backup is one <code>.tar.gz</code> file on the web host</p>
      <p>Backups contain unencrypted credentials. Keep the directory private and restore only trusted files</p>
      <p class="backup-directory" hidden>Directory: <code></code></p>
    </section>
    <p>Restore a stopped or deleted VM on its original host</p>
    <p class="save-status backup-status" role="status">Loading backups…</p>
    <p class="save-status backup-action-status" role="status"></p>
    <ul class="backup-operations" aria-live="polite" hidden></ul>
    <ul class="backup-list settings-list" hidden></ul>
    <template>
      <li class="settings-card backup-card">
        <div>
          <h3></h3>
          <p class="save-status"><span></span> · <time></time> · <span></span></p>
          <p><code></code></p>
          <p class="save-status backup-reason"></p>
        </div>
        <div class="backup-actions">
          <button type="button" class="secondary" value="restore" aria-haspopup="dialog">Restore</button>
          <button type="button" class="secondary backup-delete" value="delete" aria-haspopup="dialog">Delete</button>
        </div>
      </li>
    </template>
    <dialog class="provisioning-dialog backup-confirmation" aria-labelledby="restore-backup-title">
      <form class="settings-card">
        <h3 id="restore-backup-title">Restore backup</h3>
        <p class="error" id="restore-backup-warning" hidden>This replaces the stopped VM, including its workspace, credentials and conversation history. Changes made after this backup will be lost</p>
        <p id="restore-backup-note">The VM starts automatically after restore. Restore does not grant device access</p>
        <label>Type the backup name to confirm <strong></strong><input name="confirmation" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus></label>
        <div class="provisioning-actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="submit" disabled>Restore backup</button>
        </div>
      </form>
    </dialog>
    <dialog class="provisioning-dialog backup-confirmation" aria-labelledby="delete-backup-title" aria-describedby="delete-backup-archive delete-backup-warning">
      <form class="settings-card">
        <h3 id="delete-backup-title">Delete backup</h3>
        <p id="delete-backup-archive"><code></code> · <time></time></p>
        <p class="error" id="delete-backup-warning">This permanently deletes the archive from the web host</p>
        <label class="choice"><input type="checkbox" required>Confirm deletion</label>
        <div class="provisioning-actions">
          <button type="button" class="secondary" autofocus>Cancel</button>
          <button type="submit" class="secondary backup-delete" disabled>Delete permanently</button>
        </div>
      </form>
    </dialog>`;
  const directory = mount.querySelector<HTMLElement>('.backup-directory')!;
  const loadStatus = mount.querySelector<HTMLElement>('.backup-status')!;
  const actionStatus = mount.querySelector<HTMLElement>('.backup-action-status')!;
  const operations = mount.querySelector<HTMLUListElement>('.backup-operations')!;
  const list = mount.querySelector<HTMLUListElement>('.backup-list')!;
  const template = mount.querySelector('template')!;
  const [dialog, deleteDialog] = mount.querySelectorAll('dialog');
  const form = dialog.querySelector('form')!;
  const warning = dialog.querySelector<HTMLElement>('#restore-backup-warning')!;
  const name = dialog.querySelector('strong')!;
  const confirmation = form.querySelector('input')!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const deleteForm = deleteDialog.querySelector('form')!;
  const checkbox = deleteForm.querySelector('input')!;
  const confirmDelete = deleteForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  let data: Backups | undefined;
  let target: Backup | undefined;
  let request: AbortController | undefined;
  let timer: number | undefined;
  let posting = false;

  const visible = () => location.pathname === '/settings/backups' && !mount.closest('[hidden]');

  function backupRow(backup: Backup) {
    const row = template.content.cloneNode(true) as DocumentFragment;
    row.querySelector('h3')!.textContent = backup.name;
    const [host, bytes] = row.querySelectorAll('span');
    host.textContent = backup.host;
    bytes.textContent = fileSize(backup.bytes);
    const created = row.querySelector('time')!;
    created.dateTime = backup.created;
    created.textContent = date.format(new Date(backup.created));
    row.querySelector('code')!.textContent = backup.file;
    row.querySelector('.backup-reason')!.textContent = backup.canRestore ? '' : backup.reason || 'Restore unavailable';
    const restore = row.querySelector<HTMLButtonElement>('button[value="restore"]')!;
    restore.setAttribute('aria-label', `Restore backup for ${backup.name}`);
    restore.disabled = !backup.canRestore;
    restore.addEventListener('click', () => {
      target = backup;
      warning.hidden = !backup.existing;
      dialog.setAttribute('aria-describedby', backup.existing ? 'restore-backup-warning restore-backup-note' : 'restore-backup-note');
      name.textContent = backup.name;
      confirmation.value = '';
      submit.disabled = true;
      dialog.showModal();
    });
    const remove = row.querySelector('button[value="delete"]')!;
    remove.setAttribute('aria-label', `Delete backup for ${backup.name}, ${created.textContent}`);
    remove.addEventListener('click', () => {
      target = backup;
      deleteDialog.querySelector('code')!.textContent = backup.file;
      const time = deleteDialog.querySelector('time')!;
      time.dateTime = created.dateTime;
      time.textContent = created.textContent;
      checkbox.checked = false;
      confirmDelete.disabled = true;
      deleteDialog.showModal();
    });
    return row;
  }

  function closeConfirmations() {
    dialog.close();
    deleteDialog.close();
  }

  function render(next?: Backups) {
    if (target && (dialog.open || deleteDialog.open)) {
      const current = next?.backups.find(backup => backup.file === target?.file);
      if (current?.version !== target.version ||
        dialog.open && (!current.canRestore || current.existing !== target.existing)) closeConfirmations();
    }
    if (next?.directory !== data?.directory) {
      directory.querySelector('code')!.textContent = next?.directory ?? '';
      directory.hidden = !next;
    }
    if (JSON.stringify(next?.backups) !== JSON.stringify(data?.backups)) {
      list.replaceChildren(...(next?.backups.map(backupRow) ?? []));
      list.hidden = !next?.backups.length;
    }
    if (JSON.stringify(next?.operations) !== JSON.stringify(data?.operations)) {
      operations.replaceChildren(...(next?.operations.map(operation => {
        const row = document.createElement('li');
        const [active, done] = progress[operation.action];
        row.classList.toggle('error', Boolean(operation.error));
        row.textContent = `${operation.name}: ${operation.error || (operation.done ? done : active)}`;
        return row;
      }) ?? []));
      operations.hidden = !next?.operations.length;
    }
    status(loadStatus, !next ? 'Could not load backups' : next.backups.length ? '' : 'No backups yet. Use Back up in the agent’s Virtual machine settings', !next);
    data = next;
  }

  async function refresh() {
    window.clearTimeout(timer);
    if (!visible()) {
      closeConfirmations();
      return;
    }
    if (document.hidden || request || posting) return;
    const controller = request = new AbortController();
    const { signal } = controller;
    try {
      const response = await fetch('/api/backups', { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
      if (!response.ok) throw new Error();
      const next: Backups = await response.json();
      if (!signal.aborted && visible()) render(next);
    } catch {
      if (!signal.aborted && visible()) render();
    } finally {
      if (request === controller) {
        request = undefined;
        if (visible() && !document.hidden) timer = window.setTimeout(refresh, 2_000);
      }
    }
  }

  async function send(action: 'restore' | 'delete', { file, version }: Backup, confirmation: string | boolean) {
    if (posting || !visible()) return;
    const deleting = action === 'delete';
    const buttons = list.querySelectorAll<HTMLButtonElement>('button:enabled');
    posting = true;
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    closeConfirmations();
    for (const button of buttons) button.disabled = true;
    status(actionStatus, deleting ? 'Deleting backup…' : 'Requesting restore…');
    let error = '';
    try {
      const response = await fetch(deleting ? '/api/backups/delete' : '/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file, version, confirmation }),
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) error = (await response.json()).error;
    } catch {
      error = deleting ? 'Could not delete backup' : 'Could not request restore';
    }
    status(actionStatus, error || (deleting ? 'Backup deleted' : ''), Boolean(error));
    posting = false;
    for (const button of buttons) button.disabled = false;
    void refresh();
  }

  confirmation.addEventListener('input', () => { submit.disabled = confirmation.value !== target?.name; });
  checkbox.addEventListener('change', () => { confirmDelete.disabled = !checkbox.checked; });
  for (const confirmationDialog of [dialog, deleteDialog]) {
    confirmationDialog.querySelector('button[type="button"]')!.addEventListener('click', () => confirmationDialog.close());
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (target && confirmation.value === target.name) void send('restore', target, confirmation.value);
  });
  deleteForm.addEventListener('submit', event => {
    event.preventDefault();
    if (target && checkbox.checked) void send('delete', target, true);
  });
  window.addEventListener('popstate', () => void refresh());
  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
  document.addEventListener('visibilitychange', () => void refresh());
  return refresh;
}
