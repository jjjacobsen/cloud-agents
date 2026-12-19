import { enhanceSelect, refreshSelect } from './controls.ts';

type Host = { id: string; busy: boolean };
type Job = { id: string; host: string; name: string; status: 'creating' | 'connecting' | 'ready' | 'failed' };
const labels = { creating: 'Creating…', connecting: 'Connecting…', ready: 'Ready', failed: 'Failed' };
let refreshProvisioning: (() => void) | undefined;

export function setupProvisioning() {
  (refreshProvisioning ??= mountProvisioning())();
}

function mountProvisioning() {
  const mount = document.querySelector<HTMLElement>('#provisioning')!;
  mount.innerHTML = `
    <button type="button" class="secondary" aria-haspopup="dialog">New agent</button>
    <p class="save-status" role="status" data-error></p>
    <div class="provisioning-jobs" aria-live="polite"></div>
    <dialog class="provisioning-dialog" aria-labelledby="provisioning-title">
      <form class="settings-card">
        <h3 id="provisioning-title">New agent</h3>
        <label>Name<input name="name" maxlength="64" required autofocus></label>
        <label>Host<select name="host" disabled></select></label>
        <p class="provisioning-host-status" role="status"></p>
        <p class="error" role="alert"></p>
        <div class="provisioning-actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="submit" disabled>Create</button>
        </div>
      </form>
    </dialog>`;
  const open = mount.querySelector<HTMLButtonElement>('button')!;
  const status = mount.querySelector<HTMLElement>('.save-status')!;
  const list = mount.querySelector<HTMLElement>('.provisioning-jobs')!;
  const dialog = mount.querySelector('dialog')!;
  const form = dialog.querySelector('form')!;
  const name = form.querySelector('input')!;
  const select = form.querySelector('select')!;
  const guide = form.querySelector<HTMLElement>('.provisioning-host-status')!;
  const error = form.querySelector<HTMLElement>('.error')!;
  const cancel = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
  const create = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  enhanceSelect(select);

  let hosts: Host[] | undefined;
  let jobs: Job[] = [];
  let pending: Promise<void> | undefined;
  let timer: number | undefined;
  let submitting = false;

  function updateControls() {
    const message = status.textContent || (!hosts ? 'Checking for connected hosts…' : !hosts.length
      ? 'No hosts are online. Start a provisioning worker on a host to connect it' : !select.value
      ? 'All connected hosts are busy' : '');
    if (guide.textContent !== message) guide.textContent = message;
    name.disabled = cancel.disabled = submitting;
    select.disabled = submitting || !select.value;
    create.disabled = submitting || !select.value || !name.value.trim();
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
    list.replaceChildren(...jobs.map(job => {
      const row = document.createElement('p');
      row.textContent = `${job.name}: ${labels[job.status]}`;
      row.toggleAttribute('data-error', job.status === 'failed');
      if (job.status === 'ready') {
        const link = document.createElement('a');
        link.href = `/settings/agents?agent=${encodeURIComponent(job.id)}`;
        link.textContent = 'Open settings';
        link.setAttribute('aria-label', `Open settings for ${job.name}`);
        row.append(' · ', link);
      }
      return row;
    }));
  }

  const visible = () => location.pathname === '/settings/agents' && !mount.closest('[hidden]');

  async function load() {
    try {
      const response = await fetch('/api/provision', { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error();
      const data: { hosts: Host[]; jobs: Job[] } = await response.json();
      if (status.textContent !== '') status.textContent = '';
      showHosts(data.hosts);
      showJobs(data.jobs);
    } catch {
      const message = 'Could not load provisioning status';
      if (status.textContent !== message) status.textContent = message;
    }
    updateControls();
  }

  function refresh() {
    window.clearTimeout(timer);
    if (!visible()) return dialog.close();
    if (pending || submitting) return;
    pending = load().finally(() => {
      pending = undefined;
      if (!visible()) return dialog.close();
      if (dialog.open || jobs.some(job => job.status === 'creating' || job.status === 'connecting')) {
        timer = window.setTimeout(refresh, 2_000);
      }
    });
  }

  open.addEventListener('click', () => {
    name.value = error.textContent = '';
    updateControls();
    dialog.showModal();
    refresh();
  });
  cancel.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (submitting) event.preventDefault();
  });
  name.addEventListener('input', updateControls);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const agent = { host: select.value, name: name.value.trim() };
    submitting = true;
    error.textContent = '';
    create.textContent = 'Creating…';
    updateControls();
    try {
      await pending;
      const response = await fetch('/api/provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agent),
        signal: AbortSignal.timeout(10_000),
      });
      const result: { id: string } | { error: string } = await response.json();
      if ('error' in result) {
        error.textContent = result.error;
        return;
      }
      if (!response.ok) throw new Error();
      showJobs([...jobs.filter(job => job.host !== agent.host), { ...agent, id: result.id, status: 'creating' }]);
      dialog.close();
    } catch {
      error.textContent = 'Could not create agent';
    } finally {
      submitting = false;
      create.textContent = 'Create';
      updateControls();
      refresh();
    }
  });
  return refresh;
}
