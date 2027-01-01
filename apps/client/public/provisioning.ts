import { enhanceSelect, refreshSelect } from './controls.ts';
import { setupCopy } from './copy.ts';
import { openTerminal } from './terminal.ts';
import type { AgentLayout } from '../../../packages/protocol/index.ts';
import type { HostAndroid, HostCapacity as Capacity, HostPlatform, KvmCreationStage, ProvisioningJob as Job,
  VmArch, VmSize as Sizes } from '../../../packages/protocol/provisioning.ts';

type Host = Capacity & HostPlatform & { id: string; busy: boolean };
type Focus = Partial<Pick<Job, 'host' | 'name' | 'id'>> & { started?: number; previousId?: string; error?: string; fromList?: boolean };
type Create = Pick<Job, 'host' | 'name'> & { group: string } & (Sizes & { storage?: string } | { source: string });
const groupField = '<label>Group<select name="group" data-select-search></select></label>';
const timeout = 10_000;
const active = (job: Job) => job.status === 'creating' || job.status === 'connecting';
const stageLabels: Record<KvmCreationStage, string> = {
  'check-request': 'Checking the creation request',
  'copy-disk': 'Copying the VM disk',
  'configure-vm': 'Configuring the VM',
  'boot-vm': 'Booting the VM',
  'check-guest': 'Waiting for guest setup and checking isolation',
  'reboot-vm': 'Rebooting to apply the guest identity',
  'prepare-clone': 'Preparing the cloned guest',
  'install-runner': 'Installing the runner',
  'update-runner': 'Updating the runner',
  'start-runner': 'Starting the runner and checking its connection',
  'finish-setup': 'Finalizing VM setup',
};

export function provisioningPath(id: string) {
  return `/settings/agents?${new URLSearchParams({ provisioning: id })}`;
}

let provision: ReturnType<typeof mountProvisioning> | undefined;
let refreshHosts: (() => Promise<void>) | undefined;

const size = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, roundingMode: 'floor' });

const sizing = [
  { name: 'cpus', label: 'CPUs', min: 1, max: 64, value: 2 },
  { name: 'memory', label: 'RAM (GiB)', min: 1, max: 512, value: 3 },
  { name: 'disk', label: 'Disk (GiB)', min: 8, max: 4096, value: 24 },
] as const;
const sizeInputs = `<div class="provisioning-sizes">${sizing.map(({ name, label, min, max, value }) =>
  `<label>${label}<input name="${name}" type="number" min="${min}" max="${max}" value="${value}" required></label>`).join('')}</div>`;

function readSizes(fields: HTMLInputElement[]): Sizes {
  const [cpus, memory, disk] = fields.map(field => field.valueAsNumber);
  return { cpus, memory, disk };
}

function diskResources({ disk, availableDisk }: Pick<Capacity, 'disk' | 'availableDisk'>) {
  return `${size.format(availableDisk)}/${size.format(disk)} GiB free`;
}

function hostResources(host: Capacity, disk: Pick<Capacity, 'disk' | 'availableDisk'> | null = host) {
  const resources = `CPU: ${host.cpus} logical · RAM: ~${size.format(host.availableMemory)}/${size.format(host.memory)} GiB available`;
  return disk ? `${resources} · Disk: ${diskResources(disk)}` : resources;
}

function hostLabel(id: string, { kind, node, arch }: { kind?: HostPlatform['kind']; node?: string; arch?: VmArch }) {
  if (kind === 'proxmox') return `${id} · Proxmox VE${node ? ` (${node})` : ''}`;
  if (kind === 'kvm') return `${id} · Linux KVM${arch ? ` (${arch})` : ''}`;
  return kind === 'lima' ? `${id} · Lima` : id;
}

function text(element: HTMLElement, value: string) {
  if (element.textContent !== value) element.textContent = value;
}

async function loadProvisioning(signal: AbortSignal): Promise<{ hosts: Host[]; jobs: Job[] }> {
  const response = await fetch('/api/provision', { signal });
  if (!response.ok) throw new Error();
  return response.json();
}

export function setupProvisioning(onRoute: () => void, layout: () => AgentLayout | undefined, admin = true) {
  document.querySelector<HTMLElement>('#provisioning')!.hidden = !admin;
  if (admin) provision ??= mountProvisioning(onRoute, layout);
  provision?.refresh();
}

export function setupHosts() {
  void (refreshHosts ??= mountHosts())();
}

function mountHosts() {
  const mount = document.querySelector<HTMLElement>('#hosts')!;
  const command = 'bash ops/enable-mac.sh WEB_HOST --host HOST_ID';
  const example = 'bash ops/enable-mac.sh ops@web.example.com --host build-mac';
  const prompts = {
    lima: 'Register this Apple silicon Mac as a Cloud Agents VM host. Follow “Register a Mac host” in docs/arm64.md in the Cloud Agents repository. Ask for the web server SSH destination and a unique host ID. Verify the host appears in Settings → Hosts. Do not create a VM.',
    proxmox: 'Register this Proxmox VE node as a Cloud Agents VM host. Follow docs/proxmox.md in the Cloud Agents repository. Ask for the cloud-init template ID, guest subnet and client SSH destination. Register one unique host ID for the node. Verify the host appears in Settings → Hosts. Do not create a VM.',
    kvm: 'Register this Linux KVM host for Cloud Agents. Follow docs/linux-kvm.md and use ops/enable-kvm.sh from the Cloud Agents repository. Ask for the web server SSH destination and a unique host ID. Verify the host appears in Settings → Hosts. Do not create a VM.',
  };
  mount.innerHTML = `
    <section class="settings-card" aria-labelledby="connected-hosts-title">
      <h3 id="connected-hosts-title">Connected hosts</h3>
      <p class="save-status" role="status">Checking for connected hosts…</p>
      <ul class="provisioning-hosts" hidden></ul>
    </section>
    <section class="settings-card" aria-labelledby="register-host-title">
      <h3 id="register-host-title">Register a host</h3>
      <label>Host type<select name="host-type"><option value="proxmox">Proxmox VE</option><option value="lima">Apple silicon Mac (Lima)</option><option value="kvm">Linux KVM</option></select></label>
      <p>Give this prompt to an agent on the host with access to the Cloud Agents repository</p>
      <pre data-host-prompt></pre>
      <button type="button" class="secondary">Copy prompt</button>
      <h4>Manual setup</h4>
      <div data-host-setup="lima" hidden>
        <p>On the Mac, use Lima 2.3 or later and Node 24 from PATH or mise. Run this from the Cloud Agents repository as the user who owns the VMs:</p>
        <pre><code>${command}</code></pre>
        <p><code>WEB_HOST</code> is the SSH destination of the server running the web client. Only the Mac needs passwordless SSH access to that server, not the reverse</p>
        <p><code>HOST_ID</code> is a unique name you choose for this Mac. Use up to 32 lowercase letters, digits and single hyphens</p>
        <p>Example: <code>${example}</code></p>
        <p>At macOS login, the worker, tunnels and provisioned VMs start automatically. If a VM stays offline, check <code>limactl list</code> on the Mac</p>
      </div>
      <div data-host-setup="proxmox">
        <p>Run one worker on each Proxmox node with its own host ID. Prepare an Ubuntu 24.04 AMD64 cloud-init template, then run <code>ops/enable-proxmox.sh</code> from the Cloud Agents repository as described in <code>docs/proxmox.md</code></p>
      </div>
      <div data-host-setup="kvm" hidden>
        <p>On an ARM64 or x86-64 Linux host, follow <code>docs/linux-kvm.md</code>. Run <code>ops/enable-kvm.sh</code> from the Cloud Agents repository with the web server SSH destination and a unique host ID</p>
      </div>
    </section>`;
  const type = mount.querySelector('select')!;
  const prompt = mount.querySelector<HTMLElement>('[data-host-prompt]')!;
  const setup = mount.querySelectorAll<HTMLElement>('[data-host-setup]');
  const showSetup = () => {
    prompt.textContent = prompts[type.value as HostPlatform['kind']];
    for (const item of setup) item.hidden = item.dataset.hostSetup !== type.value;
  };
  showSetup();
  setupCopy(mount.querySelector('button')!, () => prompt.textContent);
  enhanceSelect(type);
  type.addEventListener('change', showSetup);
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
        const resources = document.createElement('span');
        resources.className = 'provisioning-resources';
        resources.textContent = hostResources(host, host.kind === 'proxmox' ? null : host);
        row.append(`${hostLabel(host.id, host)} · ${host.busy ? 'busy' : 'available'}`, resources);
        if (host.kind === 'proxmox') {
          const stores = document.createElement('span');
          stores.className = 'provisioning-resources';
          stores.textContent = host.storages.map(store => `${store.id}: ${diskResources(store)}`).join(' · ') || 'No active VM image storage';
          row.append(stores);
        } else if (host.kind === 'kvm') {
          const capability = document.createElement('span');
          capability.className = 'provisioning-resources';
          capability.textContent = 'New member access requires verified isolation for each VM';
          row.append(capability);
        }
        return row;
      }));
    }
    timer = window.setTimeout(refresh, 2_000);
  };
}

function mountProvisioning(onRoute: () => void, layout: () => AgentLayout | undefined) {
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
      <progress max="6" aria-label="VM setup milestones"></progress>
      <p class="save-status" role="status"></p>
      <button type="button" class="secondary">Back to agents</button>
    </section>
    <dialog class="provisioning-dialog new-agent-dialog" aria-labelledby="provisioning-title">
      <form class="settings-card">
        <h3 id="provisioning-title">New agent</h3>
        <label>Name<input name="name" maxlength="64" required autofocus></label>
        ${groupField}
        <label>Host<select name="host" disabled data-select-search></select></label>
        <label>Disk storage<select name="storage" disabled data-select-search></select></label>
        <div class="provisioning-capacity">
          <p class="provisioning-resources"></p>
          <p class="provisioning-host-status" role="status"></p>
        </div>
        <details>
          <summary>Advanced</summary>
          ${sizeInputs}
        </details>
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
  const meter = progress.querySelector('progress')!;
  const progressStatus = progress.querySelector<HTMLElement>('.save-status')!;
  const dialog = mount.querySelector('dialog')!;
  const form = dialog.querySelector('form')!;
  const name = form.querySelector<HTMLInputElement>('[name="name"]')!;
  const select = form.querySelector<HTMLSelectElement>('[name="host"]')!;
  const storageSelect = form.querySelector<HTMLSelectElement>('[name="storage"]')!;
  const groupSelect = form.querySelector<HTMLSelectElement>('[name="group"]')!;
  const details = form.querySelector('details')!;
  const resources = form.querySelector<HTMLElement>('.provisioning-resources')!;
  const guide = form.querySelector<HTMLElement>('.provisioning-host-status')!;
  const fields = [...form.querySelectorAll<HTMLInputElement>('input[type="number"]')];
  const cancel = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
  const create = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  enhanceSelect(select);
  enhanceSelect(storageSelect);
  const storageField = storageSelect.closest<HTMLElement>('.select-field')!;
  enhanceSelect(groupSelect);

  function showGroups(field: HTMLSelectElement) {
    const selected = field.value;
    const options = (layout() ?? []).flatMap(item => typeof item === 'string' ? [] : [new Option(item.name, item.id)]);
    field.replaceChildren(new Option('Ungrouped', ''), ...options);
    field.value = options.some(option => option.value === selected) ? selected : '';
    field.closest<HTMLElement>('.select-field')!.hidden = !options.length;
    refreshSelect(field);
  }

  let hosts: Host[] | undefined;
  let storageHost: string | undefined;
  let jobs: Job[] = [];
  const jobRows = new Map<string, { row: HTMLElement; label: HTMLElement; button: HTMLButtonElement }>();
  let progressKey: string | number | undefined;
  let request: AbortController | undefined;
  let timer: number | undefined;
  let submitting = false;

  const visible = () => location.pathname === '/settings/agents' && !mount.closest('[hidden]');
  function focused(): Focus | undefined {
    if (!visible()) return;
    const id = new URLSearchParams(location.search).get('provisioning');
    const target: Focus | undefined = history.state?.provisioning;
    return id ? target?.id === id ? target : { id } : target;
  }

  function showStorages(host: Host | undefined) {
    const stores = host?.kind === 'proxmox' ? host.storages : undefined;
    storageField.hidden = !stores;
    storageSelect.toggleAttribute('disabled', !stores?.length || Boolean(host?.busy || status.textContent));
    if (!stores) {
      if (host || storageHost !== select.value) storageHost = undefined;
      return;
    }
    const sameHost = storageHost === host?.id;
    if (!sameHost || stores.length + 1 !== storageSelect.options.length ||
        stores.some((store, index) => store.id !== storageSelect.options[index + 1].value)) {
      const selected = sameHost ? storageSelect.value : '';
      const placeholder = new Option('Choose a storage', '');
      placeholder.hidden = true;
      storageSelect.replaceChildren(placeholder, ...stores.map(store => new Option(store.id, store.id)));
      storageSelect.value = stores.some(store => store.id === selected) ? selected : '';
      storageHost = host?.id;
      refreshSelect(storageSelect);
    }
    return stores.find(store => store.id === storageSelect.value);
  }

  function updateControls() {
    const host = hosts?.find(host => host.id === select.value);
    const storage = showStorages(host);
    const disk = host?.kind === 'proxmox' ? storage ?? null : host;
    const capacity = [host?.cpus, host?.availableMemory, disk?.availableDisk];
    fields.forEach((field, index) => {
      const { max } = sizing[index];
      field.max = String(Math.min(max, Math.floor(capacity[index] ?? max)));
    });
    const fits = fields.every(field => field.validity.valid);
    const message = status.textContent || (!hosts ? 'Checking for online hosts…' : !hosts.length ? 'No hosts are online'
      : !host ? select.value ? 'This host is offline' : 'All online hosts are busy' : host.busy ? 'This host is busy'
      : host.kind === 'proxmox' && !host.storages.length ? 'This node has no active storage that supports VM images'
      : host.kind === 'proxmox' && !storage ? 'Choose a disk storage'
      : fields.some(field => Number(field.max) < Number(field.min)) ? 'Not enough free CPU, RAM or disk space'
      : !fits ? 'Check the CPU, RAM and disk sizes in Advanced' : '');
    text(resources, host && !status.textContent ? hostResources(host, disk) : '');
    text(guide, message);
    open.disabled = submitting;
    select.toggleAttribute('disabled', Boolean(status.textContent || !hosts?.some(host => !host.busy)));
    create.disabled = select.disabled || !host || host.busy || !name.value.trim() || !fits || host.kind === 'proxmox' && !storage;
  }

  function showHosts(next: Host[]) {
    const previous = hosts;
    const sameOptions = previous?.length === next.length && next.every((host, index) =>
      host.id === previous[index].id && host.busy === previous[index].busy && hostLabel(host.id, host) === hostLabel(host.id, previous[index]));
    hosts = next;
    if (sameOptions) return;
    const selected = select.value;
    const options = next.map(host => {
      const label = hostLabel(host.id, host);
      const option = new Option(host.busy ? `${label} · busy` : label, host.id);
      option.disabled = host.busy;
      return option;
    });
    const available = next.find(host => !host.busy);
    const keepOffline = dialog.open && selected && !next.some(host => host.id === selected);
    if (keepOffline) {
      const offline = new Option(`${selected} · offline`, selected);
      offline.disabled = true;
      options.unshift(offline);
    } else if (!available) options.unshift(new Option('No available hosts', ''));
    select.replaceChildren(...options);
    select.value = keepOffline || next.some(host => host.id === selected && (dialog.open || !host.busy)) ? selected : available?.id ?? '';
    refreshSelect(select);
  }

  function showJobs(next: Job[]) {
    jobs = next;
    const visibleJobs = jobs.filter(job => job.status !== 'ready');
    const ids = new Set(visibleJobs.map(job => job.id));
    for (const [id, { row }] of jobRows) {
      if (ids.has(id)) continue;
      row.remove();
      jobRows.delete(id);
    }
    for (const { id, name, status } of visibleJobs) {
      let entry = jobRows.get(id);
      if (!entry) {
        const row = document.createElement('div');
        row.className = 'provisioning-job';
        const label = document.createElement('span');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        button.textContent = 'View progress';
        button.addEventListener('click', () => enterProgress({ id }));
        row.append(label, button);
        list.append(row);
        jobRows.set(id, entry = { row, label, button });
      }
      text(entry.label, `${name}: ${status === 'failed' ? 'Failed' : status === 'creating' ? 'Creating…' : 'Connecting…'}`);
      entry.label.toggleAttribute('data-error', status === 'failed');
      entry.button.setAttribute('aria-label', `View progress for ${name}`);
    }
  }

  function showProgress(message: string, error = false) {
    meter.style.visibility = error ? 'hidden' : '';
    meter.removeAttribute('value');
    progressStatus.toggleAttribute('data-error', error);
    text(progressStatus, message);
  }

  function showJobProgress(job: Job) {
    const stage = job.stage && stageLabels[job.stage];
    if (job.status === 'failed') {
      showProgress(`Agent creation failed. ${stage ? `Last step: ${stage}. ` : ''}Check the host worker logs`, true);
    } else if (job.status === 'ready') showProgress('Opening settings…');
    else if (job.status === 'connecting') showProgress('Waiting for the agent to connect…');
    else if (!job.hostConnected) showProgress('Waiting for the host to reconnect…');
    else showProgress(stage ? `${stage}…` : 'Creating VM…');
    if (job.status === 'ready') meter.value = meter.max;
    else if (job.status === 'connecting') meter.value = 5;
    else if (job.stage && job.hostConnected && job.status === 'creating') {
      const completed: Record<KvmCreationStage, number> = {
        'check-request': 0, 'copy-disk': 1, 'configure-vm': 1, 'boot-vm': 2, 'check-guest': 2,
        'reboot-vm': 2, 'prepare-clone': 3, 'install-runner': 3, 'update-runner': 3,
        'start-runner': 4, 'finish-setup': 5,
      };
      meter.value = completed[job.stage];
    }
  }

  function syncFocus() {
    const target = focused();
    mount.toggleAttribute('data-focused', Boolean(target));
    overview.hidden = Boolean(target);
    progress.hidden = !target;
    const key = target?.started ?? target?.id;
    if (target && progressKey !== key) {
      const job = jobs.find(job => job.id === target.id);
      text(title, job?.name ?? target.name ?? 'Creation progress');
      if (job) showJobProgress(job);
      else showProgress(target.error ?? 'Checking creation status…', Boolean(target.error));
      title.focus({ preventScroll: true });
    } else if (!target && progressKey !== undefined && visible()) {
      const button = typeof progressKey === 'string' ? jobRows.get(progressKey)?.button : undefined;
      (button ?? open).focus({ preventScroll: true });
    }
    progressKey = key;
  }

  function enterProgress(target: Focus) {
    history.pushState({ provisioning: { ...target, fromList: visible() } }, '', target.id ? provisioningPath(target.id) : '/settings/agents');
    onRoute();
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
    text(title, job.name);
    showJobProgress(job);
    if (job.status === 'ready') {
      history.replaceState(null, '', `/settings/agents?${new URLSearchParams({ agent: job.id, tab: 'general' })}`);
      onRoute();
      return false;
    }
    if (!target.id) history.replaceState({ provisioning: { ...target, id: job.id } }, '', provisioningPath(job.id));
    return active(job);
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
      request?.abort();
      request = undefined;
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

  window.addEventListener('pageshow', event => {
    if (event.persisted) syncRoute();
  });
  progress.querySelector('button')!.addEventListener('click', () => {
    if (focused()?.fromList) history.back();
    else {
      history.replaceState(null, '', '/settings/agents');
      onRoute();
    }
  });
  open.addEventListener('click', () => {
    showGroups(groupSelect);
    updateControls();
    dialog.showModal();
    refresh();
  });
  cancel.addEventListener('click', () => dialog.close());
  form.addEventListener('input', updateControls);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!create.disabled) void submit({ host: select.value, name: name.value.trim(), group: groupSelect.value, ...readSizes(fields),
      storage: storageField.hidden ? undefined : storageSelect.value }, dialog);
  });

  async function submit(agent: Create, activeDialog: HTMLDialogElement) {
    if (submitting) return;
    const { host, name: requestedName } = agent;
    const group = layout()?.find(item => typeof item !== 'string' && item.id === agent.group);
    const target = { host, name: typeof group === 'object' ? `${group.name} - ${requestedName}` : requestedName,
      started: Date.now(), previousId: jobs.find(job => job.host === host)?.id };
    submitting = true;
    request?.abort();
    request = undefined;
    activeDialog.close();
    enterProgress(target);
    showProgress('Submitting creation request…');
    updateControls();
    let result: { id: string; name: string } | { error: string } | undefined;
    try {
      const response = await fetch('/api/provision', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agent),
        keepalive: true,
        signal: AbortSignal.timeout(timeout),
      });
      const body: { id: string; name: string } | { error: string } = await response.json();
      if (!response.ok && !('error' in body)) throw new Error();
      result = body;
    } catch {
      // The server can accept the request before the connection fails. Check its status below.
      result = undefined;
    }
    submitting = false;
    if (activeDialog === dialog && result && 'id' in result) {
      name.value = '';
      groupSelect.value = '';
      refreshSelect(groupSelect);
      for (const field of fields) field.value = field.defaultValue;
      details.open = false;
    }
    const current = focused();
    if (current?.started === target.started) {
      if (result && 'id' in result) {
        history.replaceState({ provisioning: { ...current, ...result } }, '', provisioningPath(result.id));
        text(title, result.name);
        showProgress('Creation request accepted');
      } else if (result) {
        history.replaceState({ provisioning: { ...current, ...result } }, '');
        showProgress(result.error, true);
      } else showProgress('Checking creation status…');
    }
    updateControls();
    refresh();
  }
  return { refresh: syncRoute, showGroups, submit };
}

type MachineAction = 'start' | 'stop' | 'restart' | 'backup' | 'resize' | 'duplicate' | 'delete' | 'attach-android' | 'detach-android';
type MachineCommand = {
  action: Exclude<MachineAction, 'duplicate'>;
  phase: 'sending' | 'accepted' | 'checking';
  sizes?: Sizes;
};
const machineProgress: Record<string, string> = {
  backup: 'Backing up…', delete: 'Deleting VM…', update: 'Updating VM…', upgrade: 'Upgrading VM…', restore: 'Restoring VM…',
  'attach-android': 'Attaching Android device…', 'detach-android': 'Detaching Android device…',
};
const machineResult: Partial<Record<MachineAction, { status: Machine['status']; label: string }>> = {
  start: { status: 'running', label: 'VM started' },
  stop: { status: 'stopped', label: 'VM stopped' },
  restart: { status: 'running', label: 'VM restarted' },
  resize: { status: 'stopped', label: 'Resources saved' },
};
type Machine = Sizes & {
  host: string;
  kind?: HostPlatform['kind'];
  node?: string;
  arch?: string;
  hostArch?: VmArch;
  isolated?: boolean;
  storage?: string;
  status: 'running' | 'stopped' | 'unknown' | 'host-offline' | 'unmanaged';
  capacity?: Capacity;
  android?: HostAndroid;
  runner: 'offline' | 'idle' | 'running' | 'finished' | 'error';
  busy: boolean;
  action?: string;
  backupComplete?: boolean;
  backupBlock?: string;
  error?: string;
  name: string;
};

let selectMachine: ((id: string) => void) | undefined;

export function setupMachine(section: HTMLElement, id: string, onMissing: () => void) {
  if (!id && !selectMachine) return;
  (selectMachine ??= mountMachine(section, onMissing))(id);
}

function mountMachine(section: HTMLElement, onMissing: () => void) {
  section.setAttribute('aria-labelledby', 'machine-title');
  section.innerHTML = `
    <div class="machine-heading">
      <h3 id="machine-title">Virtual machine</h3>
      <button type="button" class="secondary" aria-haspopup="dialog" disabled>Terminal</button>
    </div>
    <dl class="machine-details">
      <div><dt>Host</dt><dd data-host></dd></div>
      <div><dt>VM</dt><dd data-vm aria-live="polite"></dd></div>
      <div><dt>Runner</dt><dd data-runner></dd></div>
    </dl>
    <p class="provisioning-resources"></p>
    <div class="machine-actions">
      <button type="button" class="secondary" value="start">Start</button>
      <button type="button" class="secondary" value="stop">Stop</button>
      <button type="button" class="secondary" value="restart">Restart</button>
      <button type="button" class="secondary" value="backup" aria-describedby="backup-machine-note">Back up</button>
      <button type="button" class="secondary" value="resize" aria-haspopup="dialog">Resize</button>
      <button type="button" class="secondary" value="duplicate" aria-haspopup="dialog">Duplicate</button>
      <button type="button" class="secondary machine-delete" value="delete">Delete</button>
    </div>
    <p class="provisioning-resources" data-machine-backup><span id="backup-machine-note">Backup stops and restarts a running VM. </span><a href="/settings/backups">View backups</a></p>
    <p class="provisioning-resources" data-proxmox-note hidden></p>
    <p class="machine-status save-status" role="status"></p>
    <div class="machine-android" hidden>
      <p id="machine-android-status" class="provisioning-resources" role="status"></p>
      <button type="button" class="secondary" aria-describedby="machine-android-status"></button>
    </div>
    <dialog class="provisioning-dialog machine-resize-dialog" aria-labelledby="resize-machine-title">
      <form class="settings-card">
        <h3 id="resize-machine-title" tabindex="-1" autofocus>Resize VM</h3>
        <p class="provisioning-resources"></p>
        ${sizeInputs}
        <p class="provisioning-host-status" role="status"></p>
        <div class="provisioning-actions">
          <button type="button" class="secondary">Close</button>
          <button type="submit" disabled>Save</button>
        </div>
      </form>
    </dialog>
    <dialog class="provisioning-dialog" aria-labelledby="duplicate-machine-title" aria-describedby="duplicate-machine-warning">
      <form class="settings-card">
        <h3 id="duplicate-machine-title">Duplicate agent</h3>
        <p id="duplicate-machine-warning" class="provisioning-warning">This copies the whole VM, including credentials, signed-in browser sessions and stored history. The copy starts a new chat with no member access. The original stays stopped</p>
        <label>New name<input name="name" maxlength="64" required autofocus></label>
        ${groupField}
        <div class="provisioning-actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="submit" disabled>Duplicate</button>
        </div>
      </form>
    </dialog>
    <dialog class="provisioning-dialog" aria-labelledby="delete-machine-title" aria-describedby="delete-machine-warning">
      <form class="settings-card">
        <h3 id="delete-machine-title">Delete agent</h3>
        <p class="error" id="delete-machine-warning">This permanently deletes the VM, workspace, credentials and conversation history. No backup is made. Revoke external access separately</p>
        <label>Type the agent name to confirm <strong></strong><input name="confirmation" autocomplete="off" autocapitalize="off" spellcheck="false" required autofocus></label>
        <div class="provisioning-actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="submit" class="secondary machine-delete" disabled>Delete permanently</button>
        </div>
      </form>
    </dialog>`;
  const host = section.querySelector<HTMLElement>('[data-host]')!;
  const vm = section.querySelector<HTMLElement>('[data-vm]')!;
  const runner = section.querySelector<HTMLElement>('[data-runner]')!;
  const resources = section.querySelector<HTMLElement>('.provisioning-resources')!;
  const status = section.querySelector<HTMLElement>('.machine-status')!;
  const terminalButton = section.querySelector<HTMLButtonElement>('.machine-heading button')!;
  const buttons = section.querySelectorAll<HTMLButtonElement>('.machine-actions button, .machine-android button');
  const backupNote = section.querySelector<HTMLElement>('[data-machine-backup]')!;
  const proxmoxNote = section.querySelector<HTMLElement>('[data-proxmox-note]')!;
  const androidRow = section.querySelector<HTMLElement>('.machine-android')!;
  const androidStatus = androidRow.querySelector('p')!;
  const androidButton = androidRow.querySelector('button')!;
  const resizeDialog = section.querySelector<HTMLDialogElement>('.machine-resize-dialog')!;
  const resizeForm = resizeDialog.querySelector('form')!;
  const resizeFields = [...resizeForm.querySelectorAll<HTMLInputElement>('input')];
  const resizeResources = resizeForm.querySelector<HTMLElement>('.provisioning-resources')!;
  const resizeGuide = resizeForm.querySelector<HTMLElement>('.provisioning-host-status')!;
  const save = resizeForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const duplicateDialog = section.querySelector<HTMLDialogElement>('[aria-labelledby="duplicate-machine-title"]')!;
  const duplicateForm = duplicateDialog.querySelector('form')!;
  const duplicateName = duplicateForm.querySelector('input')!;
  const duplicateGroup = duplicateForm.querySelector('select')!;
  enhanceSelect(duplicateGroup);
  const duplicate = duplicateForm.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const dialog = section.querySelector<HTMLDialogElement>('[aria-labelledby="delete-machine-title"]')!;
  const form = dialog.querySelector('form')!;
  const name = form.querySelector('strong')!;
  const confirmation = form.querySelector('input')!;
  const cancel = form.querySelector<HTMLButtonElement>('button[type="button"]')!;
  const remove = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const commands = new Map<string, MachineCommand>();
  let id = '';
  let machine: Machine | undefined;
  let request: AbortController | undefined;
  let timer: number | undefined;
  let loadError = '';
  let commandError = '';
  let completed = '';

  const path = () => '/api/machine/' + encodeURIComponent(id);
  const visible = () => Boolean(id) && location.pathname === '/settings/agents' && !section.closest('[hidden]') && !history.state?.provisioning;
  const working = () => machine?.busy || machine?.runner === 'running';
  const label = (value: string) => value[0].toUpperCase() + value.slice(1);

  function can(action: MachineAction) {
    if (!machine || loadError || machine.action || commands.has(id) || working()) return false;
    if (machine.kind === 'proxmox' && (action === 'duplicate' || action === 'backup')) return false;
    if (machine.kind !== 'lima' && (action === 'attach-android' || action === 'detach-android')) return false;
    const android = machine.android;
    if (action === 'attach-android') return Boolean(android && !android.assigned) && machine.status === 'running' &&
      (machine.runner === 'idle' || machine.runner === 'finished');
    if (action === 'detach-android') return android?.assigned === id;
    const stopped = machine.status === 'stopped' && machine.runner === 'offline';
    if (action === 'delete') return stopped && android?.assigned !== id;
    if (action === 'start') return stopped;
    if (action === 'backup') return stopped ||
      (machine.status === 'running' && (machine.runner === 'idle' || machine.runner === 'finished'));
    if (action === 'resize' || action === 'duplicate') return stopped && Boolean(machine.capacity);
    return machine.status === 'running';
  }

  function updateResize() {
    if (!resizeDialog.open) return;
    const current = machine!;
    const capacity = current.capacity;
    if (capacity) {
      const limits = [capacity.cpus, capacity.availableMemory, current.disk + capacity.availableDisk];
      resizeFields.forEach((field, index) => {
        const { name, max } = sizing[index];
        field.max = String(Math.min(max, Math.floor(Math.max(current[name], limits[index]))));
      });
      resizeFields[2].min = String(Math.max(sizing[2].min, current.disk));
      text(resizeResources, current.kind === 'proxmox' && !capacity.disk
        ? `${hostResources(capacity, null)} · Disk growth requires active VM storage` : hostResources(capacity));
    }
    const pending = commands.get(id);
    const available = can('resize');
    for (const field of resizeFields) field.readOnly = Boolean(pending);
    const fits = resizeFields.every(field => field.validity.valid);
    const error = loadError || (!pending && commandError);
    text(resizeGuide, error || (pending ? pending.phase === 'checking' ? 'Checking resize status…' : 'Resizing VM…'
      : current.status === 'host-offline' ? 'Host offline' : current.busy ? 'Host is busy'
      : current.status !== 'stopped' ? 'Stop the VM before resizing'
      : current.runner !== 'offline' ? 'Waiting for runner to disconnect…'
      : !available ? 'Resize unavailable' : resizeFields[2].validity.rangeUnderflow ? 'Disk size cannot decrease'
      : !fits ? 'Check the CPU, RAM and disk sizes' : ''));
    resizeGuide.toggleAttribute('data-error', Boolean(error));
    save.disabled = !available || !fits || resizeFields.every((field, index) => field.valueAsNumber === current[sizing[index].name]);
  }

  let terminal: HTMLDialogElement | undefined;
  terminalButton.onclick = () => {
    terminal = openTerminal(id, machine!.name);
    terminal.addEventListener('close', () => {
      terminal = undefined;
      void refresh();
    }, { once: true });
  };

  function closeDialogs() {
    terminal?.close();
    dialog.close();
    resizeDialog.close();
    duplicateDialog.close();
  }

  function updateControls() {
    const action = commands.get(id)?.action ?? machine?.action;
    terminalButton.disabled = !machine || machine.status !== 'running' || machine.runner === 'offline' || Boolean(action || loadError);
    const transition = action === 'start' ? 'Starting…' : action === 'stop' ? 'Stopping…'
      : action === 'restart' ? 'Restarting…' : action === 'resize' ? 'Resizing…' : '';
    text(vm, transition || (machine ? label(machine.status === 'host-offline' ? 'unknown' : machine.status) : '—'));
    const error = loadError || (!action && (commandError || machine?.error));
    text(status, error || (transition ? '' : action ? machineProgress[action] ?? 'VM action in progress…'
      : !machine ? 'Checking VM status…' : machine.busy ? 'Host is busy' : working() ? 'Agent is working'
      : machine.status === 'running' && machine.runner === 'offline' ? 'Waiting for runner…'
      : machine.status === 'stopped' && machine.runner !== 'offline' ? 'Waiting for runner to disconnect…'
      : completed || (machine.backupComplete ? 'Backup complete' : '')));
    status.toggleAttribute('data-error', Boolean(error));
    const android = machine?.android;
    const assigned = android?.assigned === id;
    const assignment = assigned ? 'Assigned to this agent' : android?.assigned ? 'Assigned to another agent' : 'Not assigned';
    const proxmox = machine?.kind === 'proxmox';
    backupNote.hidden = proxmox;
    proxmoxNote.hidden = !proxmox;
    text(proxmoxNote, proxmox ? `Android requires Lima. Duplication requires Lima or Linux KVM. ${machine?.backupBlock ?? ''}` : '');
    androidRow.hidden = !android || machine?.kind !== 'lima';
    text(androidStatus, android ? `Android: ${android.name} · ${assignment}${android.assigned ? android.ready ? ' · Connected' : ' · Waiting for connection' : ''}` : '');
    androidButton.hidden = Boolean(android?.assigned && !assigned);
    androidButton.value = assigned ? 'detach-android' : 'attach-android';
    text(androidButton, assigned ? 'Detach device' : 'Attach device');
    for (const button of buttons) {
      if (button.value === 'backup' || button.value === 'duplicate') button.hidden = proxmox;
      button.disabled = !can(button.value as MachineAction);
    }
    updateResize();
    if (duplicateDialog.open) duplicate.disabled = !can('duplicate') || !duplicateName.value.trim();
    if (!dialog.open) return;
    if (!can('delete')) dialog.close();
    else {
      text(name, machine!.name);
      remove.disabled = confirmation.value !== machine!.name;
    }
  }

  function showMachine(info?: Machine) {
    const owner = info?.host ? hostLabel(info.host, { kind: info.kind, node: info.node, arch: info.hostArch }) : '—';
    text(host, info?.status === 'host-offline' ? `${owner} (offline)` : owner);
    text(runner, !info ? '—' : info.runner === 'running' ? 'Working'
      : info.runner === 'finished' ? 'Idle' : label(info.runner));
    const isolation = info?.kind === 'kvm' ? ` · Isolation: ${info.isolated ? 'verified' : 'not verified'}` : '';
    text(resources, info?.cpus ? `${info.arch ? info.arch + ' · ' : ''}CPU: ${info.cpus} · RAM: ${size.format(info.memory)} GiB · Disk: ${size.format(info.disk)} GiB${info.storage ? ` (${info.storage})` : ''}${isolation}` : '—');
  }

  function stopRefresh() {
    window.clearTimeout(timer);
    request?.abort();
    request = undefined;
  }

  async function refresh() {
    if (!visible()) {
      stopRefresh();
      closeDialogs();
      return;
    }
    window.clearTimeout(timer);
    if (request || commands.get(id)?.phase === 'sending') return;
    const controller = request = new AbortController();
    const { signal } = controller;
    try {
      const response = await fetch(path(), { signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
      if (signal.aborted || !visible()) return;
      if (response.status === 404) {
        onMissing();
        return;
      }
      if (!response.ok) throw new Error();
      const info: Machine = await response.json();
      if (signal.aborted || !visible()) return;
      loadError = '';
      if (info.action || info.status !== machine?.status) completed = '';
      const pending = commands.get(id);
      let resized = false;
      if (pending) {
        if (info.action === pending.action) pending.phase = 'accepted';
        else {
          commands.delete(id);
          // The host publishes verified inventory before reporting success.
          const { action, sizes } = pending;
          const result = machineResult[action];
          if (pending.phase === 'checking') commandError = 'Could not confirm the request. Check VM status before trying again';
          else if (info.error) commandError = info.error;
          else if (result && !info.action) {
            if (info.status !== result.status || (sizes && sizing.some(({ name }) => info[name] !== sizes[name]))) {
              commandError = 'Could not confirm the VM change';
            } else {
              completed = result.label;
              resized = action === 'resize';
            }
          }
        }
      }
      machine = info;
      showMachine(info);
      updateControls();
      if (resized) resizeDialog.close();
    } catch {
      if (signal.aborted || !visible()) return;
      loadError = 'Could not load VM status';
      updateControls();
    } finally {
      if (request === controller) {
        request = undefined;
        if (visible()) timer = window.setTimeout(refresh, commands.has(id) || machine?.action ? 750 : 2_000);
      }
    }
  }

  async function send(action: Exclude<MachineAction, 'duplicate'>) {
    if (!visible() || !can(action)) return;
    if (action === 'delete' && confirmation.value !== machine!.name) return;
    if (action === 'resize' && (!resizeDialog.open || save.disabled)) return;
    if (action === 'attach-android' && !confirm('Attach the Android device? This installs the matching agent-device CLI via mise in the VM. Anyone who uses this agent can access the emulator, including its existing app data.')) return;
    if (action === 'detach-android' && !confirm('Detach the Android device? This does not erase emulator data.')) return;
    const target = id;
    const sizes = action === 'resize' ? readSizes(resizeFields) : undefined;
    const body = action === 'delete' ? { action, confirmation: confirmation.value }
      : action === 'attach-android' ? { action, confirmation: true } : { action, ...sizes };
    const pending: MachineCommand = { action, phase: 'sending', sizes };
    commands.set(target, pending);
    commandError = completed = '';
    stopRefresh();
    if (action !== 'resize') closeDialogs();
    updateControls();
    let error = '';
    try {
      const response = await fetch(path(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
      if (response.status === 202) pending.phase = 'accepted';
      else {
        error = (await response.json()).error;
        commands.delete(target);
      }
    } catch {
      // The server may have accepted the request before the connection failed.
      pending.phase = 'checking';
    }
    if (target !== id) return;
    commandError = error;
    updateControls();
    void refresh();
  }

  for (const button of buttons) button.addEventListener('click', () => {
    const action = button.value as MachineAction;
    if (!visible() || !can(action)) return;
    if (action === 'resize') {
      commandError = '';
      resizeFields.forEach((field, index) => { field.value = String(machine![sizing[index].name]); });
      resizeDialog.showModal();
      updateResize();
    } else if (action === 'duplicate') {
      duplicateName.value = '';
      duplicateGroup.value = '';
      provision!.showGroups(duplicateGroup);
      duplicateDialog.showModal();
      updateControls();
    } else if (action === 'delete') {
      confirmation.value = '';
      dialog.showModal();
      updateControls();
    } else void send(action);
  });
  resizeForm.addEventListener('input', () => {
    commandError = '';
    updateControls();
  });
  resizeForm.querySelector('button[type="button"]')!.addEventListener('click', () => resizeDialog.close());
  resizeForm.addEventListener('submit', event => {
    event.preventDefault();
    void send('resize');
  });
  duplicateName.addEventListener('input', updateControls);
  duplicateForm.querySelector('.provisioning-actions button[type="button"]')!.addEventListener('click', () => duplicateDialog.close());
  duplicateForm.addEventListener('submit', event => {
    event.preventDefault();
    if (!visible() || !can('duplicate') || duplicate.disabled) return;
    void provision!.submit({ host: machine!.host, name: duplicateName.value.trim(), group: duplicateGroup.value, source: id }, duplicateDialog);
  });
  confirmation.addEventListener('input', updateControls);
  cancel.addEventListener('click', () => dialog.close());
  form.addEventListener('submit', event => {
    event.preventDefault();
    void send('delete');
  });
  window.addEventListener('popstate', () => void refresh());
  window.addEventListener('pageshow', event => {
    if (event.persisted) void refresh();
  });

  return (next: string) => {
    if (id !== next) {
      stopRefresh();
      closeDialogs();
      id = next;
      section.hidden = !id;
      machine = undefined;
      loadError = commandError = completed = '';
      showMachine();
      updateControls();
    }
    void refresh();
  };
}
