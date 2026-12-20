import { enhanceSelect, refreshSelect } from './controls.ts';
import type { GitHubInfo, GitHubRequest, WorkspaceInfo } from '../../../packages/protocol/index.ts';

const github = 'https://github.com';

type Callback = { code: string; repository: string } | { error: string };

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
    const saved = sessionStorage.getItem(storageKey);
    sessionStorage.removeItem(storageKey);
    if (!state || !saved) return invalid;
    const pending = JSON.parse(saved);
    if (pending.state !== state || !(pending.expires > Date.now())) return invalid;
    if (failed || !code) return { error: 'GitHub did not complete app setup. Start again' };
    return { code, repository: pending.repository };
  } catch {
    return invalid;
  }
}

export function setupGitHub(
  section: HTMLElement,
  request: (body: GitHubRequest) => Promise<WorkspaceInfo>,
  agentId: string,
): (info: WorkspaceInfo) => void {
  section.innerHTML = `
    <h3>GitHub App</h3>
    <p class="github-repository">Repository: <code></code></p>
    <form method="post" target="_self">
      <p class="git-hint">Give this agent access to issues, pull requests, releases and Actions for this repository. It can also change workflows and trigger deployments</p>
      <label>Repository owner
        <select>
          <option value="personal">Personal account</option>
          <option value="organization">Organization</option>
        </select>
      </label>
      <input type="hidden" name="manifest" hidden>
      <button type="submit">Create private app</button>
    </form>
    <div class="github-app" hidden>
      <p class="github-install git-hint"><a target="_blank" rel="noopener noreferrer">Install on GitHub</a> in a new tab. Choose <strong>Only select repositories</strong> and select the repository above. Return here to check the connection</p>
      <div class="save-actions">
        <button class="secondary github-check" type="button">Check connection</button>
        <button class="secondary github-disconnect" type="button">Disconnect</button>
      </div>
      <p class="git-hint">After disconnecting, uninstall the app on GitHub to revoke its access</p>
    </div>
    <p class="github-feedback" role="status"></p>`;

  const repositoryLine = section.querySelector<HTMLElement>('.github-repository')!;
  const repositoryName = repositoryLine.querySelector('code')!;
  const form = section.querySelector('form')!;
  const owner = form.querySelector('select')!;
  const manifest = form.querySelector<HTMLInputElement>('input[name="manifest"]')!;
  const create = form.querySelector('button')!;
  enhanceSelect(owner);
  const registered = section.querySelector<HTMLElement>('.github-app')!;
  const install = section.querySelector<HTMLElement>('.github-install')!;
  const installLink = install.querySelector('a')!;
  const check = section.querySelector<HTMLButtonElement>('.github-check')!;
  const disconnect = section.querySelector<HTMLButtonElement>('.github-disconnect')!;
  const feedback = section.querySelector('.github-feedback')!;
  const storageKey = `cloud-agents-github:${agentId}`;
  const redirect = new URL('/settings/agents', location.origin);
  redirect.searchParams.set('agent', agentId);
  let callback = readCallback(agentId, storageKey);
  let repository = '';
  let app: GitHubInfo = null;
  let busy = false;
  let notice: { text: string; error?: boolean } | undefined;

  function render() {
    const mismatch = app && app.repository.toLowerCase() !== repository.toLowerCase();
    section.hidden = !repository && !app && !notice;
    repositoryName.textContent = repository || app?.repository || '';
    repositoryLine.hidden = !repositoryName.textContent;
    form.hidden = !repository || Boolean(app);
    owner.options[1].textContent = `Organization (${repository.split('/')[0]})`;
    refreshSelect(owner);
    registered.hidden = !app;
    install.hidden = !app?.slug || Boolean(mismatch) || app.status === 'connected';
    if (!install.hidden) installLink.href = `${github}/apps/${encodeURIComponent(app!.slug)}/installations/new`;
    check.hidden = Boolean(mismatch);
    owner.disabled = create.disabled = check.disabled = disconnect.disabled = busy;

    const status = mismatch ? `This app is for ${app!.repository}. Disconnect it before setup`
      : app?.status === 'connected' ? 'Connected'
      : app?.message || (app?.status === 'error' ? 'Could not connect to GitHub' : app ? 'Waiting for installation' : '');
    feedback.textContent = notice?.text ?? status;
    feedback.toggleAttribute('data-error', notice ? Boolean(notice.error) : Boolean(mismatch) || app?.status === 'error');
  }

  function update(info: WorkspaceInfo) {
    repository = info.remote.match(/^git@github\.com:([^/]+\/[^/]+)\.git$/)?.[1] ?? '';
    app = info.github;
    const result = callback;
    callback = undefined;
    if (result) {
      section.hidden = false;
      requestAnimationFrame(() => section.scrollIntoView({ block: 'nearest' }));
      if ('error' in result) notice = { text: result.error, error: true };
      else if (result.repository !== repository) notice = { text: 'The workspace repository changed. Start GitHub setup again', error: true };
      else {
        void run({ action: 'github-register', code: result.code, repository }, 'Registering GitHub App…');
        return;
      }
    }
    render();
  }

  async function run(body: GitHubRequest, progress: string, success?: string) {
    busy = true;
    notice = { text: progress };
    render();
    try {
      const info = await request(body);
      notice = success ? { text: success } : undefined;
      update(info);
    } catch (error) {
      notice = { text: (error as Error).message, error: true };
    } finally {
      busy = false;
      render();
    }
  }

  form.addEventListener('submit', event => {
    try {
      const state = crypto.randomUUID();
      const org = encodeURIComponent(repository.split('/')[0]);
      const path = owner.value === 'organization' ? `/organizations/${org}` : '';
      form.action = `${github}${path}/settings/apps/new?state=${state}`;
      manifest.value = JSON.stringify({
        name: `Cloud-${repository.split('/')[1].slice(0, 13)}-${state.slice(0, 8)}`,
        url: `${github}/${repository}`,
        redirect_url: redirect.href,
        public: false,
        default_permissions: {
          contents: 'write', issues: 'write', actions: 'write', pull_requests: 'write', workflows: 'write', checks: 'read',
        },
      });
      sessionStorage.setItem(storageKey, JSON.stringify({ state, repository, expires: Date.now() + 3_600_000 }));
    } catch {
      event.preventDefault();
      notice = { text: 'Could not start GitHub setup in this tab', error: true };
      render();
    }
  });
  check.addEventListener('click', () => void run({ action: 'github-check' }, 'Checking connection…'));
  disconnect.addEventListener('click', () => void run({ action: 'github-disconnect' }, 'Disconnecting…', 'Disconnected. Uninstall the app on GitHub'));

  return update;
}
