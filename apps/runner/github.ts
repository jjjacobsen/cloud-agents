import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { closeSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { GitHubInfo, GitHubPreset, GitHubRequest } from '../../packages/protocol/index.ts';
import { makeGuestTools } from './tools.ts';

const stateDir = join(homedir(), '.local/state/cloud-agents');
const configPath = join(stateDir, 'github.json');
const tokenPath = '/var/lib/cloud-github/token';
const repositoriesPath = '/var/lib/cloud-github/repositories';
const helperPath = '/var/lib/cloud-github/git-credential';
const gitPermissions = { contents: 'write' };
const developmentPermissions = { ...gitPermissions, issues: 'write', pull_requests: 'write', actions: 'write', workflows: 'write', checks: 'read' };
const repositoryName = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/;
const installMessage = 'Install the GitHub App with access to only selected repositories';
const minute = 60_000;

type Key = { id: number; slug: string; pem: string };
type RegisteredApp = Key & { preset: GitHubPreset };
type LegacyApp = Key & { repository: string; repositoryId?: number };
type App = RegisteredApp | LegacyApp;
type Repository = { id: number; full_name: string };
type Permissions = Record<string, string>;
let config: App | null | undefined;
let state: Pick<NonNullable<GitHubInfo>, 'status' | 'message' | 'repositories' | 'installationId'> = { status: 'install', repositories: [] };
let currentToken: string | undefined;
let timer: NodeJS.Timeout | undefined;
let pending = Promise.resolve();
let gitReady = false;

// The hash binds the allowlist to the token without storing a second copy of the secret.
const helperScript = `
  [ "$1" = get ] || exit 0
  protocol= host= path=
  while IFS='=' read -r key value && [ -n "$key" ]; do
    case "$key" in
      protocol) protocol=$value ;;
      host) host=$value ;;
      path) path=$value ;;
    esac
  done
  [ "$protocol" = https ] || exit 0
  case "$(printf '%s' "$host" | LC_ALL=C tr '[:upper:]' '[:lower:]')" in
    github.com|github.com:443) ;;
    *) exit 0 ;;
  esac
  [ -r ${tokenPath} ] && [ -r ${repositoriesPath} ] || exit 0
  token=$(cat ${tokenPath}) || exit 0
  path=$(printf '%s' "$path" | LC_ALL=C tr '[:upper:]' '[:lower:]')
  path=\${path%/}
  hash=$(printf '%s' "$token" | sha256sum) || exit 0
  grep -Fxq -- "\${hash%% *} \${path%.git}" ${repositoriesPath} || exit 0
  printf 'username=x-access-token\\npassword=%s\\n' "$token"
`;
const helper = `!/bin/sh ${helperPath}`;
const helperKey = 'credential.https://github.com.helper';
const pathKey = 'credential.https://github.com.useHttpPath';
export const githubGitOptions = ['-c', `${pathKey}=true`, '-c', `${helperKey}=${helper}`];

const legacyHelper = '!f() { if [ "$1" = get ] && [ -r /var/lib/cloud-github/token ]; then echo username=x-access-token; printf password=; cat /var/lib/cloud-github/token; echo; fi; }; f';
const setupGit = `
  set -eu
  git config --global --replace-all -- "$1" true
  git config --global --replace-all --fixed-value -- "$2" "$3" "$3"
  for file in "$HOME"/workspace/.git/config "$HOME"/repositories/*/.git/config "$HOME"/repository-archives/*/.git/config; do
    [ -f "$file" ] || continue
    keys=$(git config --file "$file" --name-only --get-regexp '^credential\\.https://[gG][iI][tT][hH][uU][bB]\\.[cC][oO][mM]/.*\\.helper$') || [ "$?" -eq 1 ]
    [ -n "$keys" ] || continue
    printf '%s\\n' "$keys" | while IFS= read -r key; do
      git config --file "$file" --unset-all --fixed-value -- "$key" "$4" || [ "$?" -eq 5 ] || exit 1
    done
  done
`;

async function prepareGit() {
  if (gitReady) return;
  atomicWrite(helperPath, helperScript, 0o640);
  const { connection, env } = makeGuestTools();
  try {
    const result = await env().exec(['sh', '-c', setupGit, '--', pathKey, helperKey, helper, legacyHelper], {
      cwd: '/home/agent', timeout: 10, inheritEnv: false,
      env: { HOME: '/home/agent', PATH: '/usr/bin:/bin' },
    }, BACKGROUND_CONTEXT);
    if (!result.ok || result.value.exitCode !== 0) throw new GitHubError('Could not configure GitHub HTTPS credentials');
  } finally {
    await connection.close();
  }
  gitReady = true;
}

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
    if (content === undefined) return config = null;
    const app = JSON.parse(content) as App;
    if ('repository' in app ? !repositoryName.test(app.repository) : app.preset !== 'git' && app.preset !== 'development') {
      throw new Error('Invalid GitHub App configuration');
    }
    return config = app;
  } catch {
    throw new GitHubError('Could not read the GitHub App configuration');
  }
}

function saveConfig(app: App) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWrite(configPath, JSON.stringify(app), 0o600);
  config = app;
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

function clearCredentials() {
  rmSync(tokenPath, { force: true });
  rmSync(repositoriesPath, { force: true });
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
  if (app) await renew(app);
}

function schedule(delay: number) {
  const next = setTimeout(() => {
    void serial(async () => {
      if (next === timer) await renewConfigured();
    }).catch(() => console.error('GitHub App renewal failed. Check the connection in Settings'));
  }, delay).unref();
  timer = next;
}

async function installation(bearer: string) {
  const installs = await json<{ id: number; repository_selection: string; suspended_at?: string | null }[]>(
    await api('/app/installations?per_page=2', 'GET', bearer), 'Could not check the GitHub App installation',
  );
  if (installs.length > 1) throw new GitHubError('Use exactly one installation for this GitHub App', 'install');
  const [install] = installs;
  if (!install || install.repository_selection !== 'selected') throw new GitHubError(installMessage, 'install');
  if (install.suspended_at) throw new GitHubError('Resume the GitHub App installation on GitHub', 'install');
  if (!numericId(install.id)) throw new GitHubError('Invalid GitHub App installation');
  return install.id;
}

async function tokenRepositories(token: string) {
  const error = 'Could not verify the repositories selected for the GitHub App';
  const repositories: Repository[] = [];
  for (let page = 1; ; page++) {
    const { total_count, repositories: batch } = await json<{ total_count: number; repositories: Repository[] }>(
      await api(`/installation/repositories?per_page=100&page=${page}`, 'GET', token), error,
    );
    repositories.push(...batch);
    if (repositories.length === total_count) break;
    if (batch.length !== 100 || repositories.length > total_count) throw new GitHubError(error);
  }
  const ids = new Set(repositories.map(repo => repo.id));
  if (ids.size !== repositories.length || repositories.some(repo => !numericId(repo.id) || !repositoryName.test(repo.full_name))) {
    throw new GitHubError(error);
  }
  return repositories;
}

async function renew(app: App, confirmSelection = false) {
  clearTimeout(timer);
  timer = undefined;
  let candidate: string | undefined;
  try {
    currentToken ??= readOptional(tokenPath);
    const bearer = jwt(app);
    const preset = 'preset' in app ? app.preset : 'development';
    const legacy = 'repository' in app && !confirmSelection ? app : undefined;
    const installationId = await installation(bearer);
    // Omit repository restrictions for the verified selected installation. GitHub then includes future selections on refresh.
    const scope = legacy ? legacy.repositoryId ? { repository_ids: [legacy.repositoryId] }
      : { repositories: [legacy.repository.split('/')[1]] } : {};
    const access = await json<{ token: string; expires_at: string; permissions: Permissions; repository_selection?: string }>(
      await api(`/app/installations/${installationId}/access_tokens`, 'POST', bearer,
        { ...scope, ...(preset === 'git' && { permissions: gitPermissions }) }),
      'Could not issue a GitHub token. Check repository access and app permissions',
    );
    if (typeof access.token !== 'string' || !access.token || /[^!-~]/.test(access.token)) throw new GitHubError('Invalid GitHub token');
    candidate = access.token;
    const required = preset === 'git' ? gitPermissions : developmentPermissions;
    if (Object.entries(required).some(([name, level]) => {
      const granted = access.permissions?.[name];
      return granted !== level && !(level === 'read' && granted === 'write');
    }) || (preset === 'git' && Object.entries(access.permissions).some(([name, level]) => name !== 'contents' && (name !== 'metadata' || level !== 'read')))) {
      throw new GitHubError('The GitHub App does not have the required permissions');
    }
    if (access.repository_selection === 'all') throw new GitHubError(installMessage, 'install');
    const selected = await tokenRepositories(candidate);
    if (!selected.length) throw new GitHubError(installMessage, 'install');
    if (legacy) {
      const [repo] = selected;
      if (selected.length !== 1 || (legacy.repositoryId ? repo.id !== legacy.repositoryId : repo.full_name.toLowerCase() !== legacy.repository.toLowerCase())) {
        throw new GitHubError('The GitHub token is not limited to the original repository');
      }
      if (!legacy.repositoryId) saveConfig({ ...legacy, repositoryId: repo.id });
    }
    const expires = Date.parse(access.expires_at);
    if (!(expires > Date.now())) throw new GitHubError('Invalid GitHub token expiry');
    await prepareGit();
    if ('repository' in app && confirmSelection) saveConfig({ id: app.id, slug: app.slug, pem: app.pem, preset });
    const repositories = selected.map(repo => repo.full_name).sort();
    const hash = createHash('sha256').update(candidate).digest('hex');
    atomicWrite(repositoriesPath, repositories.map(repo => `${hash} ${repo.toLowerCase()}\n`).join(''), 0o640);
    atomicWrite(tokenPath, candidate, 0o640);
    const previous = currentToken;
    currentToken = candidate;
    const missing = ['Secrets', 'Environments'].filter(name => access.permissions[name.toLowerCase()] !== 'write');
    const message = legacy ? 'Connected to the original repository. Select Refresh to confirm access to all repositories selected on GitHub'
      : preset === 'development' && missing.length ? `Connected. Missing write access: ${missing.join(', ')}`
      : access.permissions.administration ? 'Connected. Includes repository administration' : 'Connected';
    state = { status: 'connected', message, repositories, installationId };
    schedule(Math.max(1_000, expires - Date.now() - 5 * minute));
    if (previous && previous !== candidate) await revoke(previous).catch(() => {});
  } catch (error) {
    const failure = error instanceof GitHubError ? error : new GitHubError('Could not renew the GitHub token');
    state = { status: failure.status, message: failure.message, repositories: [] };
    schedule(minute);
    try {
      clearCredentials();
    } finally {
      if (candidate && candidate !== currentToken) await revoke(candidate).catch(() => {});
      await revokeCurrent().catch(() => {});
    }
    if (failure.status === 'error') throw failure;
  }
}

export function githubInfo(): GitHubInfo {
  const app = loadConfig();
  return app && { slug: app.slug, preset: 'preset' in app ? app.preset : 'development', ...state };
}

export function startGitHub(): void {
  void serial(renewConfigured).catch(() => console.error('GitHub App startup failed. Check the connection in Settings'));
}

export async function manageGitHub(request: GitHubRequest): Promise<void> {
  try {
    await serial(async () => {
      if (request.action === 'github-disconnect') {
        clearTimeout(timer);
        timer = undefined;
        currentToken ??= readOptional(tokenPath);
        clearCredentials();
        rmSync(configPath, { force: true });
        config = null;
        state = { status: 'install', repositories: [] };
        await revokeCurrent().catch(() => {
          throw new GitHubError('GitHub App disconnected locally, but token revocation failed');
        });
        return;
      }

      const app = loadConfig();
      if (request.action !== 'github-register') {
        if (!app) throw new GitHubError('Register a GitHub App first');
        return renew(app, true);
      }
      if (app) throw new GitHubError('Disconnect the current GitHub App before registering another');
      if (request.preset !== 'git' && request.preset !== 'development') throw new GitHubError('Invalid GitHub permission preset');
      if (typeof request.code !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(request.code)) throw new GitHubError('Invalid GitHub code');
      const result = await json<{ id: number; slug: string; pem: string; public?: boolean }>(
        await api(`/app-manifests/${encodeURIComponent(request.code)}/conversions`, 'POST'),
        'Could not register the GitHub App. Start registration again',
      );
      // The manifest requests a private App. GitHub can omit visibility in the conversion response.
      if (result.public === true || !numericId(result.id) || typeof result.slug !== 'string'
        || !/^[a-z0-9][a-z0-9-]*$/i.test(result.slug) || createPrivateKey(result.pem).asymmetricKeyType !== 'rsa') {
        throw new GitHubError('GitHub did not return a valid private app');
      }
      saveConfig({ id: result.id, slug: result.slug, pem: result.pem, preset: request.preset });
      state = { status: 'install', message: installMessage, repositories: [] };
      schedule(minute);
    });
  } catch (error) {
    if (error instanceof GitHubError) throw error;
    throw new GitHubError('Could not manage the GitHub App');
  }
}
