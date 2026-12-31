import { enhanceSelect } from './controls.ts';
import type { GitHubInfo, GitHubPreset, GitHubRequest } from '../../../packages/protocol/index.ts';

const github = 'https://github.com';
const presets = { git: 'Git only', development: 'Development' };
type Pending = { state: string; expires: number; preset: GitHubPreset; organization: string; administration: boolean };
type Callback = { pending: Pending; code: string } | { pending?: Pending; error: string };

function readCallback(agentId: string, storageKey: string): Callback | undefined {
  const url = new URL(location.href);
  const params = url.searchParams;
  if (url.pathname !== '/settings/agents' || params.get('agent') !== agentId) return;
  if (!params.has('code') && !params.has('state') && !params.has('error')) return;

  const code = params.get('code');
  const state = params.get('state');
  const failed = params.has('error');
  for (const key of ['code', 'state', 'error', 'error_description', 'error_uri']) params.delete(key);
  history.replaceState(history.state, '', url);

  const invalid = { error: 'Could not verify GitHub setup. Start again' };
  try {
    const saved = localStorage.getItem(storageKey);
    if (!state || !saved) return invalid;
    const pending = JSON.parse(saved) as Pending;
    if (pending.state !== state) return invalid;
    localStorage.removeItem(storageKey);
    if (!(pending.expires > Date.now()) || !Object.hasOwn(presets, pending.preset)) return invalid;
    if (failed || !code) return { error: 'GitHub did not complete app setup. Start again', pending };
    return { code, pending };
  } catch {
    return invalid;
  }
}

export function setupGitHub(
  section: HTMLElement,
  request: (body: GitHubRequest) => Promise<void>,
  agentId: string,
  agentName: () => string,
) {
  section.innerHTML = `
    <h3>GitHub App</h3>
    <form method="post" target="_blank" rel="noopener" hidden>
      <div class="model-fields">
        <label>Permissions
          <select class="github-permissions">
            <option value="git">${presets.git}</option>
            <option value="development">${presets.development}</option>
          </select>
        </label>
        <label>App owner
          <select class="github-owner">
            <option value="personal">Personal account</option>
            <option value="organization">Organization</option>
          </select>
        </label>
      </div>
      <label class="github-organization" hidden>Organization name
        <input required pattern="[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*" maxlength="39" autocomplete="off" autocapitalize="none" spellcheck="false">
      </label>
      <p class="git-hint github-git">Read and write repository contents</p>
      <div class="github-development" hidden>
        <p class="git-hint">Manage code, issues, pull requests, releases, workflows, repository secrets, and environment secrets and variables. Trigger deployments</p>
        <label class="choice"><input type="checkbox">Allow repository administration</label>
        <p class="git-hint">Required to create or edit environments. Also allows repository deletion</p>
      </div>
      <input type="hidden" name="manifest">
      <button type="submit">Create private app</button>
    </form>
    <div class="github-app" hidden>
      <p><strong class="github-slug"></strong> · <span class="github-preset"></span></p>
      <div>
        <strong>Granted repositories</strong>
        <ul class="github-repositories"></ul>
      </div>
      <p class="git-hint">On GitHub, choose <strong>Only select repositories</strong>. Select Refresh here after you change access</p>
      <a class="github-manage" target="_blank" rel="noopener noreferrer"></a>
      <div class="save-actions">
        <button class="secondary github-check" type="button">Refresh</button>
        <button class="secondary github-disconnect" type="button">Disconnect</button>
      </div>
    </div>
    <p class="github-feedback" role="status"></p>`;

  const form = section.querySelector('form')!;
  const preset = form.querySelector<HTMLSelectElement>('.github-permissions')!;
  const owner = form.querySelector<HTMLSelectElement>('.github-owner')!;
  const organization = form.querySelector<HTMLInputElement>('.github-organization input')!;
  const administration = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const git = form.querySelector<HTMLElement>('.github-git')!;
  const development = form.querySelector<HTMLElement>('.github-development')!;
  const create = form.querySelector('button')!;
  const manifest = form.querySelector<HTMLInputElement>('input[name="manifest"]')!;
  const registered = section.querySelector<HTMLElement>('.github-app')!;
  const slug = registered.querySelector('.github-slug')!;
  const presetName = registered.querySelector('.github-preset')!;
  const list = registered.querySelector('.github-repositories')!;
  const manage = registered.querySelector<HTMLAnchorElement>('.github-manage')!;
  const check = registered.querySelector<HTMLButtonElement>('.github-check')!;
  const disconnect = registered.querySelector<HTMLButtonElement>('.github-disconnect')!;
  const feedback = section.querySelector('.github-feedback')!;
  const storageKey = `cloud-agents-github:${agentId}`;
  const redirect = new URL('/settings/agents', location.origin);
  redirect.searchParams.set('agent', agentId);
  redirect.searchParams.set('tab', 'workspace');
  let callback = readCallback(agentId, storageKey);
  const pending = callback?.pending;
  let app: GitHubInfo | undefined;
  let busy = false;
  let notice: { text: string; error?: boolean } | undefined;

  if (pending) {
    preset.value = pending.preset;
    owner.value = pending.organization ? 'organization' : 'personal';
    organization.value = pending.organization;
    administration.checked = pending.administration;
  }
  enhanceSelect(preset);
  enhanceSelect(owner);

  function renderForm() {
    organization.disabled = owner.value !== 'organization';
    organization.parentElement!.hidden = organization.disabled;
    development.hidden = preset.value !== 'development';
    git.hidden = !development.hidden;
  }
  owner.addEventListener('change', renderForm);
  preset.addEventListener('change', renderForm);
  renderForm();

  function render() {
    form.hidden = app === undefined || Boolean(app);
    registered.hidden = !app;
    for (const button of [create, check, disconnect]) button.ariaDisabled = String(busy);
    const status = app?.message || (app?.status === 'connected' ? 'Connected' : app?.status === 'error'
      ? 'Could not connect to GitHub' : app ? 'Waiting for installation' : '');
    const message = notice?.text ?? status;
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.toggleAttribute('data-error', notice ? Boolean(notice.error) : app?.status === 'error');
  }

  function update(info: GitHubInfo) {
    const previous = app;
    const focused = document.activeElement;
    app = info;
    if (app) {
      if (slug.textContent !== app.slug) slug.textContent = app.slug;
      if (presetName.textContent !== presets[app.preset]) presetName.textContent = presets[app.preset];
      const installed = app.installationId !== undefined || app.status === 'connected';
      const manageText = installed ? 'Manage access on GitHub' : 'Install on GitHub';
      // GitHub offers Configure for accounts where this app is already installed.
      manage.href = `${github}/apps/${encodeURIComponent(app.slug)}/installations/new`;
      if (manage.textContent !== manageText) manage.textContent = manageText;
      const repos = app.repositories;
      if (!previous || repos.length !== previous.repositories.length || repos.some((repo, i) => repo !== previous.repositories[i])) {
        const scroll = previous ? list.scrollTop : 0;
        list.replaceChildren(...(repos.length ? repos : ['No repositories granted']).map(repo => {
          const item = document.createElement('li');
          item.textContent = repo;
          return item;
        }));
        list.scrollTop = scroll;
      }
    }
    const result = callback;
    callback = undefined;
    if (result && 'error' in result) notice = { text: result.error, error: true };
    render();
    if (app && form.contains(focused)) manage.focus({ preventScroll: true });
    if (!app && registered.contains(focused)) create.focus({ preventScroll: true });
    if (result && 'code' in result) {
      void run({ action: 'github-register', code: result.code, preset: result.pending.preset }, 'Registering GitHub App…');
    }
  }

  async function run(body: GitHubRequest, progress: string, success?: string) {
    if (busy) return;
    notice = { text: progress };
    render();
    try {
      await request(body);
      notice = success ? { text: success } : undefined;
    } catch (error) {
      notice = { text: (error as Error).message, error: true };
    } finally {
      render();
    }
  }

  form.addEventListener('submit', event => {
    if (busy || app) {
      event.preventDefault();
      return;
    }
    try {
      const state = crypto.randomUUID();
      const org = organization.disabled ? '' : organization.value;
      const path = org ? `/organizations/${encodeURIComponent(org)}` : '';
      const selected = preset.value as GitHubPreset;
      const admin = selected === 'development' && administration.checked;
      form.action = `${github}${path}/settings/apps/new?state=${state}`;
      manifest.value = JSON.stringify({
        // GitHub limits App names to 34 characters. Keep the random suffix intact.
        name: `Cloud Agents - ${Array.from(agentName()).slice(0, 10).join('').trimEnd()} ${state.slice(0, 8)}`,
        url: 'https://github.com/jjjacobsen/cloud-agents',
        redirect_url: redirect.href,
        public: false,
        default_permissions: {
          contents: 'write',
          ...(selected === 'development' && {
            issues: 'write', actions: 'write', pull_requests: 'write', workflows: 'write', checks: 'read',
            secrets: 'write', environments: 'write', ...(admin && { administration: 'write' }),
          }),
        },
      });
      // The callback runs in another tab. Never share the code or Workspace drafts.
      const saved: Pending = { state, expires: Date.now() + 3_600_000, preset: selected, organization: org, administration: admin };
      localStorage.setItem(storageKey, JSON.stringify(saved));
    } catch {
      event.preventDefault();
      notice = { text: 'Could not start GitHub setup in this tab', error: true };
      render();
    }
  });
  check.addEventListener('click', () => void run({ action: 'github-check' }, 'Refreshing GitHub access…'));
  disconnect.addEventListener('click', () => void run({ action: 'github-disconnect' }, 'Disconnecting…', 'Disconnected from this agent'));

  return { update, setBusy(value: boolean) { busy = value; render(); } };
}
