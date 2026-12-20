import { enhanceSelect, refreshSelect } from './controls.ts';
import { setupCopy } from './copy.ts';

type Host = { id: string; busy: boolean };
type Job = { id: string; host: string; name: string; status: 'creating' | 'connecting' | 'ready' | 'failed' };
type Focus = Pick<Job, 'host' | 'name'> & { id?: string; started?: number; previousId?: string; error?: string };
const timeout = 10_000;
const active = (job: Job) => job.status === 'creating' || job.status === 'connecting';
let refreshProvisioning: (() => void) | undefined;
let refreshHosts: (() => Promise<void>) | undefined;

function text(element: HTMLElement, value: string) {
  if (element.textContent !== value) element.textContent = value;
}

async function loadProvisioning(signal: AbortSignal): Promise<{ hosts: Host[]; jobs: Job[] }> {
  const response = await fetch('/api/provision', { signal });
  if (!response.ok) throw new Error();
  return response.json();
}

export function setupProvisioning() {
  (refreshProvisioning ??= mountProvisioning())();
}

export function setupHosts() {
  void (refreshHosts ??= mountHosts())();
}

function mountHosts() {
  const mount = document.querySelector<HTMLElement>('#hosts')!;
  const command = 'bash ops/enable-mac.sh WEB_HOST --host HOST_ID';
  const example = 'bash ops/enable-mac.sh ops@web.example.com --host build-mac';
  const prompt = 'Register this Apple silicon Mac as a Cloud Agents VM host. Follow “Register a Mac host” in docs/arm64.md in the Cloud Agents repository. Ask for the web server SSH destination and a unique host ID. Verify the host appears in Settings → Hosts. Do not create a VM.';
  mount.innerHTML = `
    <section class="settings-card" aria-labelledby="connected-hosts-title">
      <h3 id="connected-hosts-title">Connected hosts</h3>
      <p class="save-status" role="status">Checking for connected hosts…</p>
      <ul class="provisioning-hosts" aria-live="polite" hidden></ul>
    </section>
    <section class="settings-card" aria-labelledby="register-host-title">
      <h3 id="register-host-title">Register a host</h3>
      <label>Host type<select name="host-type"><option>Apple silicon Mac (Lima)</option></select></label>
      <p>Give this prompt to an agent on the new Mac with access to the Cloud Agents repository</p>
      <pre data-host-prompt></pre>
      <button type="button" class="secondary">Copy prompt</button>
      <h4>Manual setup</h4>
      <p>On the Mac, use Lima 2.3 or later and Node 24 from PATH or mise. Run this from the Cloud Agents repository as the user who owns the VMs:</p>
      <pre><code>${command}</code></pre>
      <p><code>WEB_HOST</code> is the SSH destination of the server running the web client. Only the Mac needs passwordless SSH access to that server, not the reverse</p>
      <p><code>HOST_ID</code> is a unique name you choose for this Mac. Use up to 32 lowercase letters, digits and single hyphens</p>
      <p>Example: <code>${example}</code></p>
      <p>At macOS login, the worker, tunnels and provisioned VMs start automatically. If a VM stays offline, check <code>limactl list</code> on the Mac</p>
    </section>`;
  mount.querySelector<HTMLElement>('[data-host-prompt]')!.textContent = prompt;
  setupCopy(mount.querySelector('button')!, () => prompt);
  enhanceSelect(mount.querySelector('select')!);
  const status = mount.querySelector<HTMLElement>('.save-status')!;
  const list = mount.querySelector('ul')!;
  const visible = () => location.pathname === '/settings/hosts' && !mount.closest('[hidden]');
  let hosts: Host[] | undefined;
  let timer: number | undefined;
  let loading = false;

  return async function refresh() {
    window.clearTimeout(timer);
    if (!visible() || loading) return;
    loading = true;
    const next = await loadProvisioning(AbortSignal.timeout(timeout)).then(data => data.hosts, () => undefined);
    loading = false;
    if (!visible()) return;
    text(status, !next ? 'Could not load connected hosts' : !next.length ? 'No hosts are connected' : '');
    status.toggleAttribute('data-error', !next);
    list.hidden = !next?.length;
    if (next && JSON.stringify(next) !== JSON.stringify(hosts)) {
      hosts = next;
      list.replaceChildren(...next.map(host => {
        const row = document.createElement('li');
        row.textContent = `${host.id} (${host.busy ? 'busy' : 'available'})`;
        return row;
      }));
    }
    timer = window.setTimeout(refresh, 2_000);
  };
}

function mountProvisioning() {
  const mount = document.querySelector<HTMLElement>('#provisioning')!;
  mount.innerHTML = `
    <div class="provisioning-overview">
      <div class="provisioning-toolbar">
        <button type="button" class="secondary" aria-haspopup="dialog">New agent</button>
      </div>
      <p class="save-status" role="status" data-error></p>
      <div class="provisioning-jobs" aria-live="polite"></div>
    </div>
    <section class="settings-card provisioning-progress" aria-labelledby="provisioning-progress-title" hidden>
      <h3 id="provisioning-progress-title" tabindex="-1"></h3>
      <p class="save-status" role="status"></p>
      <button type="button" class="secondary">Back to agents</button>
    </section>
    <dialog class="provisioning-dialog" aria-labelledby="provisioning-title">
      <form class="settings-card">
        <h3 id="provisioning-title">New agent</h3>
        <label>Name<input name="name" maxlength="64" required autofocus></label>
        <label>Host<select name="host" disabled></select></label>
        <p class="provisioning-host-status" role="status"></p>
        <div class="provisioning-actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="submit" disabled>Create</button>
        </div>
      </form>
    </dialog>`;
  const overview = mount.querySelector<HTMLElement>('.provisioning-overview')!;
  const open = overview.querySelector('button')!;
  const status = overview.querySelector<HTMLElement>('.save-status')!;
  const list = overview.querySelector<HTMLElement>('.provisioning-jobs')!;
  const progress = mount.querySelector<HTMLElement>('.provisioning-progress')!;
  const title = progress.querySelector('h3')!;
  const progressStatus = progress.querySelector<HTMLElement>('.save-status')!;
  const dialog = mount.querySelector('dialog')!;
  const form = dialog.querySelector('form')!;
  const name = form.querySelector('input')!;
  const select = form.querySelector('select')!;
  const guide = form.querySelector<HTMLElement>('.provisioning-host-status')!;
  const cancel = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
  const create = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  enhanceSelect(select);

  let hosts: Host[] | undefined;
  let jobs: Job[] = [];
  let request: AbortController | undefined;
  let timer: number | undefined;
  let submitting = false;

  const visible = () => location.pathname === '/settings/agents' && !mount.closest('[hidden]');
  const focused = () => visible() ? history.state?.provisioning as Focus | undefined : undefined;

  function updateControls() {
    const message = status.textContent || (!hosts ? 'Checking for online hosts…' : !hosts.length ? 'No hosts are online' : '');
    text(guide, message || (!select.value ? 'All online hosts are busy' : ''));
    open.disabled = submitting;
    select.disabled = Boolean(message || !select.value);
    create.disabled = select.disabled || !name.value.trim();
  }

  function showHosts(next: Host[]) {
    if (JSON.stringify(next) === JSON.stringify(hosts)) return;
    hosts = next;
    const available = next.filter(host => !host.busy);
    const selected = select.value;
    const options = next.map(host => {
      const option = new Option(host.busy ? `${host.id} (busy)` : host.id, host.id);
      option.disabled = host.busy;
      return option;
    });
    if (!available.length) options.unshift(new Option('No available hosts', ''));
    select.replaceChildren(...options);
    select.value = available.some(host => host.id === selected) ? selected : available[0]?.id ?? '';
    refreshSelect(select);
  }

  function showJobs(next: Job[]) {
    if (JSON.stringify(next) === JSON.stringify(jobs)) return;
    jobs = next;
    list.replaceChildren(...jobs.filter(job => job.status !== 'ready').map(job => {
      const row = document.createElement('p');
      row.textContent = `${job.name}: ${job.status === 'failed' ? 'Failed' : job.status === 'creating' ? 'Creating…' : 'Connecting…'}`;
      row.toggleAttribute('data-error', job.status === 'failed');
      if (active(job)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = 'View progress';
        button.setAttribute('aria-label', `View progress for ${job.name}`);
        button.addEventListener('click', () => enterProgress(job));
        row.append(' ', button);
      }
      return row;
    }));
  }

  function showProgress(message: string, error = false) {
    progressStatus.toggleAttribute('data-error', error);
    text(progressStatus, message);
  }

  function syncFocus() {
    const target = focused();
    const wasFocused = !progress.hidden;
    mount.toggleAttribute('data-focused', Boolean(target));
    overview.hidden = Boolean(target);
    progress.hidden = !target;
    if (target) {
      title.textContent = target.name;
      showProgress(target.error ?? 'Checking creation status…', Boolean(target.error));
      title.focus();
    } else if (wasFocused && visible()) open.focus();
  }

  function enterProgress(target: Focus) {
    history.pushState({ provisioning: target }, '');
    syncFocus();
    refresh();
  }

  function updateProgress() {
    const target = focused();
    if (!target || target.error) return false;
    // A refresh can interrupt the response before this entry has an ID.
    const job = target.id ? jobs.find(job => job.id === target.id)
      : jobs.find(job => job.host === target.host && job.name === target.name && job.id !== target.previousId);
    if (!job) {
      const waiting = !target.id && target.started !== undefined && Date.now() - target.started < timeout;
      showProgress(waiting ? 'Checking creation status…' : 'Could not find the creation request', !waiting);
      return waiting;
    }
    if (job.status === 'ready') {
      showProgress('Opening settings…');
      location.replace(`/settings/agents?agent=${encodeURIComponent(job.id)}`);
      return false;
    }
    if (!target.id) history.replaceState({ provisioning: { ...target, id: job.id } }, '');
    if (job.status === 'failed') {
      showProgress('Agent creation failed', true);
      return false;
    }
    showProgress(job.status === 'creating' ? 'Creating VM…' : 'Connecting agent…');
    return true;
  }

  async function load(signal: AbortSignal) {
    let data;
    try {
      data = await loadProvisioning(AbortSignal.any([signal, AbortSignal.timeout(timeout)]));
    } catch {
      if (signal.aborted || !visible()) return;
      const message = 'Could not load provisioning status';
      text(status, message);
      updateControls();
      const target = focused();
      if (target && !target.error) {
        showProgress(message, true);
        return true;
      }
      return;
    }
    if (signal.aborted || !visible()) return;
    text(status, '');
    showHosts(data.hosts);
    showJobs(data.jobs);
    updateControls();
    return updateProgress();
  }

  function refresh() {
    window.clearTimeout(timer);
    if (!visible()) {
      dialog.close();
      return;
    }
    if (request || submitting) return;
    const controller = request = new AbortController();
    void load(controller.signal).then(waiting => {
      if (controller !== request) return;
      request = undefined;
      if (visible() && (waiting || dialog.open || jobs.some(active))) {
        timer = window.setTimeout(refresh, 2_000);
      }
    });
  }

  function syncRoute() {
    syncFocus();
    refresh();
  }

  window.addEventListener('popstate', syncRoute);
  window.addEventListener('pageshow', event => {
    if (event.persisted) syncRoute();
  });
  progress.querySelector('button')!.addEventListener('click', () => {
    history.replaceState(null, '');
    syncFocus();
    history.back();
  });
  open.addEventListener('click', () => {
    name.value = '';
    updateControls();
    dialog.showModal();
    refresh();
  });
  cancel.addEventListener('click', () => dialog.close());
  name.addEventListener('input', updateControls);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submitting || create.disabled) return;
    const agent = { host: select.value, name: name.value.trim() };
    const target = { ...agent, started: Date.now(), previousId: jobs.find(job => job.host === agent.host)?.id };
    submitting = true;
    request?.abort();
    request = undefined;
    dialog.close();
    enterProgress(target);
    showProgress('Submitting creation request…');
    updateControls();
    let result: { id: string } | { error: string } | undefined;
    try {
      const response = await fetch('/api/provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agent),
        keepalive: true,
        signal: AbortSignal.timeout(timeout),
      });
      const body: { id: string } | { error: string } = await response.json();
      if (!response.ok && !('error' in body)) throw new Error();
      result = body;
    } catch {
      // The server can accept the request before the connection fails. Check its status below.
      result = undefined;
    }
    submitting = false;
    const current = focused();
    if (current?.started === target.started) {
      if (result) {
        history.replaceState({ provisioning: { ...current, ...result } }, '');
        if ('error' in result) showProgress(result.error, true);
        else showProgress('Creating VM…');
      } else showProgress('Checking creation status…');
    }
    updateControls();
    refresh();
  });
  return syncRoute;
}
