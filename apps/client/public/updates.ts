type Agent = { id: string; name: string; version: string; stopped: boolean };
type Host = { id: string; version: string; online: boolean; agents: Agent[] };
type Updates = { web: string; latest?: string; hosts: Host[]; busy: boolean; reason?: string; message?: string; error?: string };

const timeout = 10_000;
let refreshUpdates: (() => Promise<void>) | undefined;

export function setupUpdates() {
  void (refreshUpdates ??= mountUpdates())();
}

function hostRow(host: Host) {
  const row = document.createElement('li');
  row.className = 'settings-card';
  const title = document.createElement('h3');
  title.textContent = host.id;
  const detail = document.createElement('p');
  detail.className = 'save-status';
  detail.textContent = `${host.online ? 'Online' : 'Offline'} · ${host.version || 'Unknown version'}`;
  row.append(title, detail);
  if (host.agents.length) {
    const agents = document.createElement('ul');
    agents.className = 'update-agents';
    for (const agent of host.agents) {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = agent.name;
      const version = document.createElement('span');
      version.className = 'save-status';
      version.textContent = `${agent.version || 'Unknown version'}${agent.stopped ? ' · Stopped' : ''}`;
      item.append(name, version);
      agents.append(item);
    }
    row.append(agents);
  }
  return row;
}

function mountUpdates() {
  const mount = document.querySelector<HTMLElement>('#updates')!;
  mount.innerHTML = `
    <div class="settings-card updates-summary">
      <dl class="updates-versions">
        <div><dt>Web app</dt><dd data-web>—</dd></div>
        <div><dt>Latest release</dt><dd data-latest>—</dd></div>
      </dl>
      <div class="save-actions">
        <button type="button" class="secondary" data-check disabled>Check for updates</button>
        <button type="button" data-update aria-haspopup="dialog" aria-describedby="updates-status updates-reason" disabled>Update all</button>
      </div>
      <p class="save-status" id="updates-status" role="status">Loading update status…</p>
      <p class="save-status" id="updates-reason"></p>
    </div>
    <section class="updates-hosts" aria-labelledby="updates-hosts-title" hidden>
      <h3 id="updates-hosts-title">VM hosts and agents</h3>
      <p class="save-status" hidden>No VM hosts registered</p>
      <ul class="updates-list settings-list"></ul>
    </section>
    <dialog class="provisioning-dialog" aria-labelledby="update-confirm-title" aria-describedby="update-confirm-note">
      <form class="settings-card">
        <h3 id="update-confirm-title">Update all</h3>
        <p>Update the web app, VM hosts and agents to <strong></strong>?</p>
        <p id="update-confirm-note">Services can restart. No backups are made</p>
        <div class="provisioning-actions">
          <button type="button" class="secondary" autofocus>Cancel</button>
          <button type="submit">Update all</button>
        </div>
      </form>
    </dialog>`;
  const web = mount.querySelector<HTMLElement>('[data-web]')!;
  const latest = mount.querySelector<HTMLElement>('[data-latest]')!;
  const check = mount.querySelector<HTMLButtonElement>('[data-check]')!;
  const update = mount.querySelector<HTMLButtonElement>('[data-update]')!;
  const status = mount.querySelector<HTMLElement>('#updates-status')!;
  const reason = mount.querySelector<HTMLElement>('#updates-reason')!;
  const hosts = mount.querySelector<HTMLElement>('.updates-hosts')!;
  const empty = hosts.querySelector('p')!;
  const list = hosts.querySelector('ul')!;
  const dialog = mount.querySelector('dialog')!;
  const form = dialog.querySelector('form')!;
  const target = dialog.querySelector('strong')!;
  let data: Updates | undefined;
  let pageWeb: string | undefined;
  let request: AbortController | undefined;
  let timer: number | undefined;
  let posting = '';
  let starting: string | undefined;
  let disconnected = false;
  let commandError = '';

  const visible = () => location.pathname === '/settings/updates' && !mount.closest('[hidden]');
  const different = (info: Updates, version: string) => info.web !== version || info.hosts.some(host =>
    host.version !== version || host.agents.some(agent => agent.version !== version));
  const available = () => !posting && !starting && !disconnected && !data?.busy && !data?.reason && data?.latest && different(data, data.latest)
    ? data.latest : '';

  function controls() {
    const unavailable = data?.reason || (data && !data.busy && !starting && !disconnected
      ? !data.latest ? 'Check for updates to find the latest release' : !different(data, data.latest) ? 'All components are up to date' : ''
      : '');
    const waiting = starting || data?.busy;
    const error = posting ? '' : disconnected ? waiting ? '' : 'Could not load update status'
      : data?.error || (!data?.busy && commandError) || '';
    const message = posting || error || (disconnected ? 'Waiting for the web app to reconnect…'
      : data?.message || (waiting ? 'Updating…' : data ? '' : 'Loading update status…'));
    status.toggleAttribute('data-error', Boolean(error));
    if (status.textContent !== message) status.textContent = message;
    if (reason.textContent !== unavailable) reason.textContent = unavailable;
    check.disabled = Boolean(posting || waiting);
    const version = available();
    update.disabled = !version;
    if (dialog.open && target.textContent !== version) dialog.close();
  }

  function render(next: Updates) {
    web.textContent = next.web || 'Unknown';
    latest.textContent = next.latest || 'Unknown';
    hosts.hidden = false;
    empty.hidden = Boolean(next.hosts.length);
    if (JSON.stringify(next.hosts) !== JSON.stringify(data?.hosts)) list.replaceChildren(...next.hosts.map(hostRow));
    data = next;
    controls();
  }

  async function refresh() {
    window.clearTimeout(timer);
    if (!visible()) {
      dialog.close();
      return;
    }
    if (document.hidden || request || posting) return;
    const controller = request = new AbortController();
    const { signal } = controller;
    try {
      const response = await fetch('/api/updates', { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
      if (!response.ok) throw new Error();
      const next: Updates = await response.json();
      if (signal.aborted || !visible()) return;
      if (next.busy || (starting && !different(next, starting))) commandError = '';
      starting = undefined;
      disconnected = false;
      pageWeb ??= next.web;
      render(next);
      if (!next.busy && next.web !== pageWeb) {
        pageWeb = next.web;
        location.reload();
      }
    } catch {
      if (signal.aborted || !visible()) return;
      disconnected = true;
      controls();
    } finally {
      if (request === controller) {
        request = undefined;
        if (visible() && !document.hidden) timer = window.setTimeout(refresh, 2_000);
      }
    }
  }

  async function post(path: string, body: { version?: string }) {
    const failure = body.version ? 'Could not confirm that the update started' : 'Could not check GitHub for updates';
    posting = body.version ? 'Starting update…' : 'Checking GitHub…';
    commandError = '';
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
    controls();
    try {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok) commandError = (await response.json()).error || failure;
      else starting = body.version;
    } catch {
      // The web app can restart before the POST response arrives. Recheck status without resending.
      starting = body.version;
      commandError = failure;
    } finally {
      posting = '';
      controls();
      void refresh();
    }
  }

  check.addEventListener('click', () => {
    if (visible() && !check.disabled) void post('/api/updates/check', {});
  });
  update.addEventListener('click', () => {
    if (!visible() || update.disabled) return;
    target.textContent = available();
    dialog.showModal();
  });
  form.querySelector('button[type="button"]')!.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', event => {
    event.preventDefault();
    const version = available();
    if (visible() && version && version === target.textContent) {
      dialog.close();
      void post('/api/updates', { version });
    }
  });
  window.addEventListener('popstate', () => void refresh());
  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
  document.addEventListener('visibilitychange', () => void refresh());
  return refresh;
}
