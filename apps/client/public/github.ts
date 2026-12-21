import { enhanceSelect, refreshSelect } from './controls.ts';
import type { GitHubInfo, GitHubRequest, WorkspaceInfo } from '../../../packages/protocol/index.ts';

const github = 'https://github.com';

type Callback = { url?: string } & ({ code: string; repository: string } | { error: string });

export function githubRepository(url: string) {
  const match = /^(?:git@github\.com:|https:\/\/github\.com\/)([\w][\w.-]*\/[\w][\w.-]*)$/i.exec(url);
  return match?.[1].replace(/\.git$/, '') ?? '';
}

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
    if (failed || !code) return { error: 'GitHub did not complete app setup. Start again', url: pending.url };
    return { code, repository: pending.repository, url: pending.url };
  } catch {
    return invalid;
  }
}

export function setupGitHub(
  section: HTMLElement,
  request: (body: GitHubRequest) => Promise<void>,
  agentId: string,
) {
  section.innerHTML = `
    <h3>GitHub App</h3>
    <p class="github-repository">Repository: <code></code></p>
    <form method="post" target="_self">
      <p class="github-before-clone git-hint" hidden>For a private HTTPS clone, create and install the app, then check the connection before cloning</p>
      <p class="git-hint">This agent can manage code, issues, pull requests, releases, workflows, repository secrets, and environment secrets and variables. It can trigger deployments</p>
      <label>Repository owner
        <select>
          <option value="personal">Personal account</option>
          <option value="organization">Organization</option>
        </select>
      </label>
      <label class="choice"><input type="checkbox">Allow repository administration</label>
      <p class="git-hint">Required to create or edit environments. Also allows repository deletion</p>
      <input type="hidden" name="manifest" hidden>
      <button type="submit">Create private app</button>
    </form>
    <div class="github-app" hidden>
      <p class="github-install git-hint"><a target="_blank" rel="noopener noreferrer">Install on GitHub</a> in a new tab. Choose <strong>Only select repositories</strong> and select the repository above. Return here to check the connection</p>
      <div class="save-actions">
        <button class="secondary github-check" type="button">Check connection</button>
        <button class="secondary github-disconnect" type="button">Disconnect</button>
      </div>
      <p class="git-hint">Uninstall the app on GitHub only if no other agent uses it</p>
    </div>
    <p class="github-feedback" role="status"></p>`;

  const repositoryLine = section.querySelector<HTMLElement>('.github-repository')!;
  const repositoryName = repositoryLine.querySelector('code')!;
  const beforeClone = section.querySelector<HTMLElement>('.github-before-clone')!;
  const form = section.querySelector('form')!;
  const owner = form.querySelector('select')!;
  const administration = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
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
  const pendingUrl = callback?.url;
  let repository = '';
  let registrationUrl = '';
  let app: GitHubInfo = null;
  let mismatch = false;
  let busy = false;
  let notice: { text: string; error?: boolean } | undefined;

  function render() {
    section.hidden = !repository && !app && !notice;
    repositoryName.textContent = app && !mismatch ? app.repository : repository || app?.repository || '';
    repositoryLine.hidden = !repositoryName.textContent;
    form.hidden = !repository || Boolean(app);
    beforeClone.hidden = !registrationUrl;
    const organization = `Organization (${repository.split('/')[0]})`;
    if (owner.options[1].textContent !== organization) {
      owner.options[1].textContent = organization;
      refreshSelect(owner);
    }
    registered.hidden = !app;
    install.hidden = !app?.slug || mismatch || app.status === 'connected';
    if (!install.hidden) installLink.href = `${github}/apps/${encodeURIComponent(app!.slug)}/installations/new`;
    check.hidden = mismatch;
    for (const button of [create, check, disconnect]) button.ariaDisabled = String(busy);

    const status = mismatch ? `This app is for ${app!.repository}. Disconnect it before setup`
      : app?.status === 'connected' ? app.message || 'Connected'
      : app?.message || (app?.status === 'error' ? 'Could not connect to GitHub' : app ? 'Waiting for installation' : '');
    const message = notice?.text ?? status;
    if (feedback.textContent !== message) feedback.textContent = message;
    feedback.toggleAttribute('data-error', notice ? Boolean(notice.error) : mismatch || app?.status === 'error');
  }

  function update(info: WorkspaceInfo, primaryUrl: string) {
    const current = githubRepository(info.remote);
    const candidate = /^https:\/\//i.test(primaryUrl) ? githubRepository(primaryUrl) : '';
    registrationUrl = candidate ? primaryUrl : '';
    repository = candidate || current;
    app = info.github;
    mismatch = Boolean(app && repository && app.repository.toLowerCase() !== repository.toLowerCase());

    const result = callback;
    callback = undefined;
    if (result) {
      requestAnimationFrame(() => section.scrollIntoView({ block: 'nearest' }));
      if ('error' in result) notice = { text: result.error, error: true };
      else if (result.repository.toLowerCase() !== repository.toLowerCase() || (result.url ?? '') !== registrationUrl) {
        notice = { text: 'The workspace repository changed. Start GitHub setup again', error: true };
      } else {
        void run({ action: 'github-register', code: result.code, repository, ...(result.url && { url: result.url }) }, 'Registering GitHub App…');
        return;
      }
    }
    render();
  }

  async function run(body: GitHubRequest, progress: string, success?: string) {
    if (busy) return;
    notice = { text: progress };
    render();
    try {
      const focused = document.activeElement;
      await request(body);
      notice = success ? { text: success } : undefined;
      if (focused === disconnect && document.activeElement === document.body && !form.hidden) create.focus({ preventScroll: true });
    } catch (error) {
      notice = { text: (error as Error).message, error: true };
    } finally {
      render();
    }
  }

  form.addEventListener('submit', event => {
    if (busy || !repository || app) {
      event.preventDefault();
      return;
    }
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
          secrets: 'write', environments: 'write',
          ...(administration.checked && { administration: 'write' }),
        },
      });
      sessionStorage.setItem(storageKey, JSON.stringify({ state, repository, url: registrationUrl || undefined, expires: Date.now() + 3_600_000 }));
    } catch {
      event.preventDefault();
      notice = { text: 'Could not start GitHub setup in this tab', error: true };
      render();
    }
  });
  check.addEventListener('click', () => void run({ action: 'github-check' }, 'Checking connection…'));
  disconnect.addEventListener('click', () => void run({ action: 'github-disconnect' }, 'Disconnecting…', 'Disconnected from this agent'));

  return { update, pendingUrl, setBusy(value: boolean) { busy = value; render(); } };
}
