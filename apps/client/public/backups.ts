import { setupBackupSchedule } from './backup-schedule.ts';
import { setupCopy } from './copy.ts';

type Backup = { directory: string; file: string; version: string; name?: string; host?: string; kind: 'vm' | 'installation' | 'unknown'; encrypted: boolean; created: string; bytes: number; canRestore: boolean; reason?: string; existing: boolean };
type Storage = { encrypted: boolean; locations: { directory: string; selected: boolean; isDefault: boolean; error?: string }[] };
type Operation = { id: string; name: string; action: 'backup' | 'restore' | 'start'; error?: string; done?: boolean };
type Installation = { queued: boolean; running: boolean; last?: number; error?: string; blocked?: string };
type Backups = { storage: Storage; backups: Backup[]; operations: Operation[]; installation: Installation };

const timeout = 10_000;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const size = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const progress = { backup: ['Backing up…', 'Backup complete'], restore: ['Restoring…', 'Restore complete'], start: ['Starting…', 'VM started'] };
let view: ReturnType<typeof mountBackups> | undefined;

export function setupBackups() {
  void (view ??= mountBackups()).refresh();
  setupBackupSchedule(document.querySelector<HTMLElement>('#installation-backup-schedule')!);
}

export function closeBackups() {
  view?.close();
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
    <section class="settings-card full-backup">
      <h3>Full backup</h3>
      <div class="save-actions"><button type="button" class="installation-backup" aria-haspopup="dialog" disabled>Back up everything</button><p class="save-status installation-status" role="status"></p></div>
    </section>
    <section id="installation-backup-schedule"></section>
    <section class="settings-card backup-storage" aria-label="Backup storage">
      <h3>Destinations</h3>
      <div class="backup-destinations"></div>
      <form class="backup-add">
        <label>Directory on the client server<input type="text" required autocomplete="off" spellcheck="false" placeholder="/absolute/path"></label>
        <button type="submit" class="secondary" disabled>Add destination</button>
      </form>
      <h3>Encryption</h3>
      <p class="backup-encryption-state" role="status"></p>
      <div class="backup-actions">
        <button type="button" class="secondary backup-encrypt" disabled>Enable encryption</button>
        <button type="button" class="secondary backup-unencrypt" hidden>Disable encryption</button>
      </div>
      <p class="save-status backup-storage-status" role="status"></p>
    </section>
    <p>Decrypt offline with <code>ops/decrypt-backup.ts</code>. See <code>docs/installation-backups.md</code> for full backup recovery</p>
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
    <dialog class="provisioning-dialog backup-confirmation" aria-labelledby="full-backup-title" aria-describedby="full-backup-description">
      <form class="settings-card">
        <h3 id="full-backup-title">Back up everything?</h3>
        <p id="full-backup-description">A full backup saves client data and all managed VMs in one archive. It waits for agents to finish their work, then backs up one VM at a time. VMs that were running stop for their backup and restart automatically. VMs that were off stay off</p>
        <div class="provisioning-actions">
          <button type="button" class="secondary" autofocus>Cancel</button>
          <button type="submit">Back up everything</button>
        </div>
      </form>
    </dialog>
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
        <p class="error" id="delete-backup-warning">This permanently deletes this copy from the listed location</p>
        <label class="choice"><input type="checkbox" required>Confirm deletion</label>
        <div class="provisioning-actions">
          <button type="button" class="secondary" autofocus>Cancel</button>
          <button type="submit" class="secondary backup-delete" disabled>Delete permanently</button>
        </div>
      </form>
    </dialog>
    <dialog class="provisioning-dialog backup-confirmation backup-recovery" aria-labelledby="backup-recovery-title" aria-describedby="backup-recovery-note">
      <form class="settings-card" autocomplete="off">
        <h3 id="backup-recovery-title">Save the recovery secret</h3>
        <p id="backup-recovery-note">Save this secret offline now. The client server never receives it. Without it, you cannot decrypt these backups</p>
        <div class="key-value"><code></code><button type="button" class="secondary" aria-label="Copy recovery secret">Copy</button></div>
        <label class="choice"><input type="checkbox" required>I saved the recovery secret offline</label>
        <p class="save-status backup-recovery-status" role="status"></p>
        <div class="provisioning-actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="submit" disabled>Enable encryption</button>
        </div>
      </form>
    </dialog>`;
  const backUpInstallation = mount.querySelector<HTMLButtonElement>('.installation-backup')!;
  const installationStatus = mount.querySelector<HTMLElement>('.installation-status')!;
  const destinations = mount.querySelector<HTMLElement>('.backup-destinations')!;
  const addForm = mount.querySelector<HTMLFormElement>('.backup-add')!;
  const directoryInput = addForm.querySelector('input')!;
  const add = addForm.querySelector('button')!;
  const encrypt = mount.querySelector<HTMLButtonElement>('.backup-encrypt')!;
  const unencrypt = mount.querySelector<HTMLButtonElement>('.backup-unencrypt')!;
  const encryptionState = mount.querySelector<HTMLElement>('.backup-encryption-state')!;
  const storageStatus = mount.querySelector<HTMLElement>('.backup-storage-status')!;
  const loadStatus = mount.querySelector<HTMLElement>('.backup-status')!;
  const actionStatus = mount.querySelector<HTMLElement>('.backup-action-status')!;
  const operations = mount.querySelector<HTMLUListElement>('.backup-operations')!;
  const list = mount.querySelector<HTMLUListElement>('.backup-list')!;
  const template = mount.querySelector('template')!;
  const [fullDialog, dialog, deleteDialog, recoveryDialog] = mount.querySelectorAll('dialog');
  const fullForm = fullDialog.querySelector('form')!;
  const confirmFull = fullForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const recoveryForm = recoveryDialog.querySelector('form')!;
  const recoverySecret = recoveryForm.querySelector('code')!;
  const resetCopy = setupCopy(recoveryForm.querySelector<HTMLButtonElement>('.key-value button')!, () => recoverySecret.textContent);
  const saved = recoveryForm.querySelector('input')!;
  const recoveryStatus = recoveryForm.querySelector<HTMLElement>('.backup-recovery-status')!;
  const enable = recoveryForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  let pendingKey = '';
  let storage: Storage | undefined;
  let updatingStorage = false;
  let generatingKey = false;
  const locationRows = new Map<string, { row: HTMLElement; selected: HTMLInputElement; error: HTMLElement }>();
  const archiveRows = new Map<string, { row: HTMLLIElement; snapshot: string }>();
  const form = dialog.querySelector('form')!;
  const warning = dialog.querySelector<HTMLElement>('#restore-backup-warning')!;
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
  let postingInstallation = false;
  let installationRequestError = '';

  const visible = () => location.pathname.replace(/\/$/, '') === '/settings/backups' && !mount.closest('[hidden]');

  function renderStorage(next: Storage) {
    for (const location of next.locations) {
      const { directory, isDefault, selected: checked, error } = location;
      let entry = locationRows.get(directory);
      if (!entry) {
        const row = document.createElement('div');
        row.className = 'backup-storage';
        const label = document.createElement('label');
        label.className = 'choice';
        const selected = document.createElement('input');
        selected.type = 'checkbox';
        selected.addEventListener('change', () => {
          const checked = selected.checked;
          selected.checked = !checked;
          void changeStorage({ action: 'select', directory, selected: checked });
        });
        const path = document.createElement('code');
        path.textContent = directory;
        label.append(selected, ...(isDefault ? ['Default: '] : []), path);
        const error = document.createElement('p');
        error.className = 'save-status';
        row.append(label, error);
        if (!isDefault) {
          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'secondary';
          remove.textContent = 'Remove destination';
          remove.setAttribute('aria-label', `Remove destination ${directory}`);
          remove.addEventListener('click', () => void changeStorage({ action: 'remove', directory }));
          const actions = document.createElement('div');
          actions.append(remove);
          row.append(actions);
        }
        entry = { row, selected, error };
        locationRows.set(directory, entry);
        destinations.append(row);
      }
      entry.selected.checked = checked;
      status(entry.error, error ?? '', Boolean(error));
      entry.error.hidden = !error;
    }
    for (const [directory, entry] of locationRows) {
      if (next.locations.some(location => location.directory === directory)) continue;
      entry.row.remove();
      locationRows.delete(directory);
    }
    storage = next;
    add.disabled = false;
    encrypt.disabled = generatingKey;
    encrypt.hidden = next.encrypted;
    unencrypt.hidden = !next.encrypted;
    status(encryptionState, next.encrypted ? 'New backups are encrypted. Existing archives are unchanged' : 'New backups are not encrypted');
  }

  async function changeStorage(body: Record<string, unknown>) {
    if (updatingStorage || posting || !visible()) return false;
    updatingStorage = true;
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    let error = '';
    try {
      const response = await fetch('/api/backups/storage', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      });
      if (response.ok) renderStorage(await response.json());
      else error = (await response.json()).error;
    } catch { error = 'Could not save backup storage settings'; }
    finally { updatingStorage = false; }
    status(storageStatus, error, Boolean(error));
    if (recoveryDialog.open) status(recoveryStatus, error, Boolean(error));
    void refresh();
    return !error;
  }

  addForm.addEventListener('submit', async event => {
    event.preventDefault();
    const directory = directoryInput.value;
    if (await changeStorage({ action: 'add', directory }) && directoryInput.value === directory) directoryInput.value = '';
  });
  encrypt.addEventListener('click', async () => {
    if (generatingKey || storage?.encrypted || updatingStorage) return;
    generatingKey = encrypt.disabled = true;
    try {
      const key = await crypto.subtle.generateKey({
        name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
      }, true, ['encrypt', 'decrypt']);
      const encode = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
      const [publicKey, privateKey] = await Promise.all([
        crypto.subtle.exportKey('spki', key.publicKey), crypto.subtle.exportKey('pkcs8', key.privateKey),
      ]);
      if (visible() && !storage?.encrypted) {
        pendingKey = encode(publicKey);
        recoverySecret.textContent = encode(privateKey);
        status(recoveryStatus, '');
        recoveryDialog.showModal();
      }
      new Uint8Array(privateKey).fill(0);
    } catch { status(storageStatus, 'Could not generate a recovery secret. Use HTTPS or localhost', true); }
    finally { generatingKey = encrypt.disabled = false; }
  });
  unencrypt.addEventListener('click', () => {
    if (window.confirm('Future backups will not be encrypted. Keep the recovery secret for existing archives')) {
      void changeStorage({ action: 'unencrypt', confirmation: true });
    }
  });
  function closeRecovery() {
    pendingKey = recoverySecret.textContent = '';
    saved.checked = false;
    enable.disabled = true;
    resetCopy();
    recoveryDialog.close();
  }
  recoveryDialog.addEventListener('cancel', event => { event.preventDefault(); closeRecovery(); });
  window.addEventListener('pagehide', closeRecovery);
  recoveryForm.querySelector('.provisioning-actions button[type="button"]')!.addEventListener('click', closeRecovery);
  saved.addEventListener('change', () => { enable.disabled = !saved.checked; });
  recoveryForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (pendingKey && saved.checked && await changeStorage({ action: 'encrypt', publicKey: pendingKey, saved: true })) closeRecovery();
  });

  function backupRow(backup: Backup) {
    const row = template.content.cloneNode(true) as DocumentFragment;
    const kind = backup.kind === 'installation' ? 'Full backup' : backup.kind === 'vm' ? 'VM backup' : 'Backup';
    const name = backup.name ?? (backup.encrypted ? `Encrypted ${kind.toLowerCase()}` : kind);
    row.querySelector('h3')!.textContent = name;
    const [host, bytes] = row.querySelectorAll('span');
    host.textContent = backup.host ?? (backup.encrypted ? 'Encrypted' : kind);
    bytes.textContent = fileSize(backup.bytes);
    const created = row.querySelector('time')!;
    created.dateTime = backup.created;
    created.textContent = date.format(new Date(backup.created));
    const path = `${backup.directory.replace(/\/$/, '')}/${backup.file}`;
    row.querySelector('code')!.textContent = path;
    const reason = backup.encrypted ? 'Decrypt offline first' : backup.kind === 'installation' ? 'Use the full backup recovery procedure' : backup.reason;
    row.querySelector('.backup-reason')!.textContent = backup.canRestore ? '' : reason || 'Restore unavailable';
    const restore = row.querySelector<HTMLButtonElement>('button[value="restore"]')!;
    restore.setAttribute('aria-label', `Restore backup for ${name}`);
    restore.disabled = !backup.canRestore;
    restore.addEventListener('click', () => {
      target = backup;
      warning.hidden = !backup.existing;
      dialog.setAttribute('aria-describedby', backup.existing ? 'restore-backup-warning restore-backup-note' : 'restore-backup-note');
      dialog.querySelector('strong')!.textContent = name;
      confirmation.value = '';
      submit.disabled = true;
      dialog.showModal();
    });
    const remove = row.querySelector('button[value="delete"]')!;
    remove.setAttribute('aria-label', `Delete ${path}, ${created.textContent}`);
    remove.addEventListener('click', () => {
      target = backup;
      deleteDialog.querySelector('code')!.textContent = path;
      const time = deleteDialog.querySelector('time')!;
      time.dateTime = created.dateTime;
      time.textContent = created.textContent;
      checkbox.checked = false;
      confirmDelete.disabled = true;
      deleteDialog.showModal();
    });
    return row.querySelector('li')!;
  }

  function renderArchives(backups: Backup[]) {
    const remaining = new Set(archiveRows.keys());
    let before = list.firstChild;
    for (const backup of backups) {
      const key = `${backup.directory}\0${backup.file}`;
      remaining.delete(key);
      const snapshot = JSON.stringify(backup);
      const previous = archiveRows.get(key);
      const row = previous?.snapshot === snapshot ? previous.row : backupRow(backup);
      if (previous && row !== previous.row) {
        const focused = previous.row.contains(document.activeElement) ? document.activeElement as HTMLButtonElement : undefined;
        if (before === previous.row) before = row;
        previous.row.replaceWith(row);
        if (focused) row.querySelector<HTMLButtonElement>(`button[value="${focused.value}"]:enabled`)?.focus({ preventScroll: true });
      }
      if (row !== before) list.insertBefore(row, before);
      before = row.nextSibling;
      archiveRows.set(key, { row, snapshot });
    }
    for (const key of remaining) {
      archiveRows.get(key)!.row.remove();
      archiveRows.delete(key);
    }
    list.hidden = !backups.length;
  }

  function closeConfirmations() {
    dialog.close();
    deleteDialog.close();
  }

  function close() {
    fullDialog.close();
    closeConfirmations();
    closeRecovery();
  }

  function renderInstallation(installation: Installation) {
    confirmFull.disabled = backUpInstallation.disabled = postingInstallation || installation.queued || installation.running || Boolean(installation.blocked);
    if (installation.queued || installation.running || installation.blocked) installationRequestError = '';
    const error = installation.blocked || installationRequestError || installation.error;
    status(installationStatus, installation.blocked || (installation.running ? 'Backup running…' : installation.queued ? 'Waiting for idle hosts and agents' :
      error || (installation.last ? `Last manual backup: ${date.format(installation.last)}` : '')), Boolean(installation.blocked || error && !installation.running && !installation.queued));
  }

  function render(next: Backups) {
    renderInstallation(next.installation);
    if (target && (dialog.open || deleteDialog.open)) {
      const current = next.backups.find(backup => backup.file === target?.file && backup.directory === target.directory);
      if (current?.version !== target.version ||
        dialog.open && (!current.canRestore || current.existing !== target.existing)) closeConfirmations();
    }
    if (JSON.stringify(next.storage) !== JSON.stringify(storage)) renderStorage(next.storage);
    if (JSON.stringify(next.backups) !== JSON.stringify(data?.backups)) renderArchives(next.backups);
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
    status(loadStatus, next.backups.length ? '' : 'No backups yet');
    data = next;
  }

  async function refresh() {
    window.clearTimeout(timer);
    if (!visible()) return close();
    if (document.hidden || request || posting || postingInstallation || updatingStorage) return;
    const controller = request = new AbortController();
    const { signal } = controller;
    try {
      const response = await fetch('/api/backups', { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
      if (!response.ok) throw new Error();
      const next: Backups = await response.json();
      if (!signal.aborted && visible()) render(next);
    } catch {
      if (!signal.aborted && visible()) status(loadStatus, 'Could not load backups', true);
    } finally {
      if (request === controller) {
        request = undefined;
        if (visible() && !document.hidden) timer = window.setTimeout(refresh, 2_000);
      }
    }
  }

  async function send(action: 'restore' | 'delete', { directory, file, version }: Backup, confirmation: string | boolean) {
    if (posting || updatingStorage || !visible()) return;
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
        body: JSON.stringify({ directory, file, version, confirmation }),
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

  backUpInstallation.addEventListener('click', () => fullDialog.showModal());
  fullForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (!data || confirmFull.disabled || !visible()) return;
    fullDialog.close();
    postingInstallation = true;
    installationRequestError = '';
    backUpInstallation.disabled = true;
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    try {
      const response = await fetch('/api/installation-backups', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) installationRequestError = (await response.json()).error;
      else data.installation = { ...data.installation, queued: true, error: undefined };
    } catch {
      installationRequestError = 'Could not queue the full backup';
    } finally {
      postingInstallation = false;
      renderInstallation(data.installation);
      void refresh();
    }
  });

  confirmation.addEventListener('input', () => { submit.disabled = confirmation.value !== target?.name; });
  checkbox.addEventListener('change', () => { confirmDelete.disabled = !checkbox.checked; });
  for (const confirmationDialog of [fullDialog, dialog, deleteDialog]) {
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
  return { refresh, close };
}
