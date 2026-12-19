import { enhanceSelect, refreshSelect } from './controls.ts';

type Host = { id: string; busy: boolean };
type Job = { id: string; host: string; name: string; status: 'creating' | 'connecting' | 'ready' | 'failed' };
type Focus = Pick<Job, 'host' | 'name'> & { id?: string; started?: number; previousId?: string; error?: string };
const timeout = 10_000;
const active = (job: Job) => job.status === 'creating' || job.status === 'connecting';
let refreshProvisioning: (() => void) | undefined;

export function setupProvisioning() {
  (refreshProvisioning ??= mountProvisioning())();
}

function mountProvisioning() {
  const mount = document.querySelector<HTMLElement>('#provisioning')!;
  mount.innerHTML = `
    <div class="provisioning-overview">
      <div class="provisioning-toolbar">
        <button type="button" class="secondary" aria-haspopup="dialog">New agent</button>
        <button type="button" class="secondary" aria-haspopup="dialog">Hosts</button>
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
    </dialog>
    <dialog class="provisioning-dialog" aria-labelledby="provisioning-hosts-title">
      <form class="settings-card" method="dialog">
        <h3 id="provisioning-hosts-title">Online hosts</h3>
        <p class="provisioning-host-status" role="status"></p>
        <ul class="provisioning-hosts"></ul>
        <h3>Register a host</h3>
        <p>Sign in as the Lima owner on an Apple silicon Mac with Lima 2.3 and Node 24 from mise. Verify passwordless SSH access to the running web host</p>
        <p>From the root of a trusted copy of the release, run:</p>
        <pre><code>bash ops/enable-mac.sh WEB_HOST --host HOST_ID</code></pre>
        <p>Use the SSH destination for <code>WEB_HOST</code>. Use a unique <code>HOST_ID</code> of up to 32 characters: lowercase letters, digits, and single hyphens between them</p>
        <div class="provisioning-actions"><button class="secondary">Close</button></div>
      </form>
    </dialog>`;
  const overview = mount.querySelector<HTMLElement>('.provisioning-overview')!;
  const [open, openHosts] = overview.querySelectorAll('button');
  const status = overview.querySelector<HTMLElement>('.save-status')!;
  const list = overview.querySelector<HTMLElement>('.provisioning-jobs')!;
  const progress = mount.querySelector<HTMLElement>('.provisioning-progress')!;
  const title = progress.querySelector('h3')!;
  const progressStatus = progress.querySelector<HTMLElement>('.save-status')!;
  const [dialog, hostsDialog] = mount.querySelectorAll('dialog');
  const hostsStatus = hostsDialog.querySelector<HTMLElement>('.provisioning-host-status')!;
  const hostList = hostsDialog.querySelector('ul')!;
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

  function text(element: HTMLElement, value: string) {
    if (element.textContent !== value) element.textContent = value;
  }

  function updateControls() {
    const message = status.textContent || (!hosts ? 'Checking for online hosts…' : !hosts.length ? 'No hosts are online' : '');
    text(hostsStatus, message);
    hostList.hidden = Boolean(message);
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
    hostList.replaceChildren(...next.map(host => {
      const row = document.createElement('li');
      row.textContent = host.busy ? `${host.id} (busy)` : host.id;
      return row;
    }));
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
    } else if (wasFocused && visible()) (open.disabled ? openHosts : open).focus();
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
    let data: { hosts: Host[]; jobs: Job[] };
    try {
      const response = await fetch('/api/provision', { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
      if (!response.ok) throw new Error();
      data = await response.json();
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
      hostsDialog.close();
      return;
    }
    if (request || submitting) return;
    const controller = request = new AbortController();
    void load(controller.signal).then(waiting => {
      if (controller !== request) return;
      request = undefined;
      if (visible() && (waiting || dialog.open || hostsDialog.open || jobs.some(active))) {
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
  openHosts.addEventListener('click', () => {
    updateControls();
    hostsDialog.showModal();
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
