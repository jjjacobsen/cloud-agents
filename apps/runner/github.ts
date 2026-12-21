import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { GitHubInfo, GitHubRequest } from '../../packages/protocol/index.ts';

const stateDir = join(homedir(), '.local/state/cloud-agents');
const configPath = join(stateDir, 'github.json');
const tokenPath = '/var/lib/cloud-github/token';
const requiredPermissions = { contents: 'write', issues: 'write', pull_requests: 'write', actions: 'write', workflows: 'write', checks: 'read' };
const minute = 60_000;

type App = { id: number; slug: string; pem: string; repository: string; repositoryId?: number };
type Repository = { id: number; full_name: string };
let config: App | null | undefined;
let state: Pick<NonNullable<GitHubInfo>, 'status' | 'message'> = { status: 'install' };
let currentToken: string | undefined;
let timer: NodeJS.Timeout | undefined;
let pending = Promise.resolve();

export class GitHubError extends Error {
  readonly status: 'install' | 'error';

  constructor(message: string, status: 'install' | 'error' = 'error') {
    super(message);
    this.status = status;
  }
}

function serial(run: () => Promise<void>) {
  const result = pending.then(run);
  pending = result.catch(() => {});
  return result;
}

function readOptional(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function loadConfig() {
  if (config !== undefined) return config;
  try {
    const content = readOptional(configPath);
    config = content === undefined ? null : JSON.parse(content) as App;
    return config;
  } catch {
    throw new GitHubError('Could not read the GitHub App configuration');
  }
}

function atomicWrite(path: string, text: string, mode: number) {
  const temporary = `${path}.${randomUUID()}`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fchmodSync(fd, mode); // The runner's umask blocks group access at creation
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function saveConfig(app: App) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWrite(configPath, JSON.stringify(app), 0o600);
  config = app;
}

function api(path: string, method: string, token?: string, body?: object) {
  return fetch(`https://api.github.com${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
  });
}

async function json<T>(response: Response, message: string): Promise<T> {
  if (response.ok) return response.json() as Promise<T>;
  await response.body?.cancel();
  throw new GitHubError(message);
}

function jwt(app: App) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const message = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 540, iss: String(app.id) })}`;
  return `${message}.${sign('RSA-SHA256', Buffer.from(message), app.pem).toString('base64url')}`;
}

function numericId(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}

async function revoke(token: string) {
  const response = await api('/installation/token', 'DELETE', token);
  await response.body?.cancel();
  if (!response.ok && response.status !== 401) throw new GitHubError('Could not revoke the GitHub token');
}

async function revokeCurrent() {
  if (!currentToken) return;
  await revoke(currentToken);
  currentToken = undefined;
}

async function renewConfigured() {
  const app = loadConfig();
  if (app?.repositoryId) await renew(app);
}

function schedule(delay: number) {
  const next = setTimeout(() => {
    void serial(async () => {
      if (next === timer) await renewConfigured();
    }).catch(() => console.error('GitHub App renewal failed. Check the connection in Settings'));
  }, delay).unref();
  timer = next;
}

async function renew(app: App) {
  clearTimeout(timer);
  timer = undefined;
  let candidate: string | undefined;
  try {
    currentToken ??= readOptional(tokenPath);
    const bearer = jwt(app);
    const response = await api(`/repos/${app.repository}/installation`, 'GET', bearer);
    const installMessage = 'Install the GitHub App and select the workspace repository';
    if (response.status === 404) {
      await response.body?.cancel();
      throw new GitHubError(installMessage, 'install');
    }
    const install = await json<{ id: number; repository_selection: string; permissions: Record<string, string> }>(response, 'Could not check the GitHub App installation');
    if (install.repository_selection !== 'selected') throw new GitHubError(installMessage, 'install');
    if (!numericId(install.id)) throw new GitHubError('Invalid GitHub App installation');

    // Existing installations keep their previous grants until the owner approves changes.
    const permissions: Record<string, string> = { ...requiredPermissions };
    for (const name of ['secrets', 'environments', 'administration']) {
      if (install.permissions[name] === 'write') permissions[name] = 'write';
    }
    const scope = app.repositoryId ? { repository_ids: [app.repositoryId] } : { repositories: [app.repository.split('/')[1]] };
    const access = await json<{
      token: string; expires_at: string; permissions: Record<string, string>;
      repositories?: Repository[]; repository_selection?: string;
    }>(await api(`/app/installations/${install.id}/access_tokens`, 'POST', bearer, { ...scope, permissions }), 'Could not issue a GitHub token. Check repository access and app permissions');
    if (typeof access.token !== 'string' || !access.token || /[^!-~]/.test(access.token)) throw new GitHubError('Invalid GitHub token');
    candidate = access.token;
    if (Object.entries(permissions).some(([name, level]) => access.permissions?.[name] !== level)) {
      throw new GitHubError('The GitHub App does not have the required permissions');
    }
    const scopeError = 'The GitHub token is not limited to the workspace repository';
    if (access.repository_selection === 'all') throw new GitHubError(scopeError);
    let repositories = access.repositories;
    if (!repositories) {
      const list = await json<{ total_count: number; repositories: Repository[] }>(
        await api('/installation/repositories', 'GET', candidate), scopeError,
      );
      if (list.total_count !== 1) throw new GitHubError(scopeError);
      repositories = list.repositories;
    }
    const repo = repositories[0];
    if (repositories.length !== 1 || repo.full_name.toLowerCase() !== app.repository.toLowerCase()
      || !numericId(repo.id) || (app.repositoryId && app.repositoryId !== repo.id)) throw new GitHubError(scopeError);
    const expires = Date.parse(access.expires_at);
    if (!(expires > Date.now())) throw new GitHubError('Invalid GitHub token expiry');
    if (!app.repositoryId) saveConfig({ ...app, repositoryId: repo.id });
    atomicWrite(tokenPath, candidate, 0o640);
    const previous = currentToken;
    currentToken = candidate;
    const missing = ['Secrets', 'Environments'].filter(name => !permissions[name.toLowerCase()]);
    const message = missing.length ? `Connected. Missing write access: ${missing.join(', ')}`
      : permissions.administration ? 'Connected. Includes repository administration' : 'Connected';
    state = { status: 'connected', message };
    schedule(Math.max(1_000, expires - Date.now() - 5 * minute));
    if (previous && previous !== candidate) await revoke(previous).catch(() => {});
  } catch (error) {
    const failure = error instanceof GitHubError ? error : new GitHubError('Could not renew the GitHub token');
    state = { status: failure.status, message: failure.message };
    if (config?.repositoryId) schedule(minute);
    try {
      rmSync(tokenPath, { force: true });
    } finally {
      if (candidate && candidate !== currentToken) await revoke(candidate).catch(() => {});
      await revokeCurrent().catch(() => {});
    }
    if (failure.status === 'error') throw failure;
  }
}

export function githubInfo(): GitHubInfo {
  const app = loadConfig();
  return app && { repository: app.repository, slug: app.slug, ...state };
}

export function startGitHub(): void {
  void serial(renewConfigured).catch(() => console.error('GitHub App startup failed. Check the connection in Settings'));
}

export async function manageGitHub(request: GitHubRequest, remote: string): Promise<void> {
  try {
    await serial(async () => {
      if (request.action === 'github-disconnect') {
        clearTimeout(timer);
        timer = undefined;
        currentToken ??= readOptional(tokenPath);
        rmSync(tokenPath, { force: true });
        rmSync(configPath, { force: true });
        config = null;
        state = { status: 'install' };
        await revokeCurrent().catch(() => {
          throw new GitHubError('GitHub App disconnected locally, but token revocation failed');
        });
        return;
      }

      const repository = /^(?:git@github\.com:|https:\/\/github\.com\/)([\w][\w.-]*\/[\w][\w.-]*)$/i.exec(remote)?.[1].replace(/\.git$/, '');
      const app = loadConfig();
      const expected = request.action === 'github-register' ? request.repository : app?.repository;
      if (!repository || repository.toLowerCase() !== expected?.toLowerCase()) {
        throw new GitHubError('The GitHub repository does not match the workspace remote');
      }
      if (request.action === 'github-check' && app) return renew(app);
      if (request.action !== 'github-register') throw new GitHubError('Register a GitHub App first');
      if (app) throw new GitHubError('Disconnect the current GitHub App before registering another');
      if (typeof request.code !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(request.code)) throw new GitHubError('Invalid GitHub code');
      const result = await json<{ id: number; slug: string; pem: string; public?: boolean }>(
        await api(`/app-manifests/${encodeURIComponent(request.code)}/conversions`, 'POST'),
        'Could not register the GitHub App. Start registration again',
      );
      if (result.public === true || !numericId(result.id) || typeof result.slug !== 'string'
        || !/^[a-z0-9][a-z0-9-]*$/i.test(result.slug) || createPrivateKey(result.pem).asymmetricKeyType !== 'rsa') {
        throw new GitHubError('GitHub did not return a valid private app');
      }
      saveConfig({ id: result.id, slug: result.slug, pem: result.pem, repository });
      state = { status: 'install' };
    });
  } catch (error) {
    if (error instanceof GitHubError) throw error;
    throw new GitHubError('Could not manage the GitHub App');
  }
}
