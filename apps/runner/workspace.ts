import { createHash, randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import type { WorkspaceInfo, WorkspaceRequest } from '../../packages/protocol/index.ts';
import { GitHubError, githubInfo, manageGitHub } from './github.ts';
import { makeGuestTools } from './tools.ts';

const home = '/home/agent';
const repositoriesDirectory = `${home}/repositories`;
const archiveDirectory = `${home}/repository-archives`;
const keyPath = `${home}/.ssh/cloud-agents_ed25519`;
const commandEnv: Record<string, string> = { HOME: home, PATH: '/usr/bin:/bin' };
const gitEnv = {
  ...commandEnv,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};
const hostLabel = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const host = `${hostLabel}(?:\\.${hostLabel})*`;
const part = '[A-Za-z0-9_][A-Za-z0-9_.-]*';
const sshUrl = new RegExp(`^git@(${host}):(${part})/(${part}\\.git)$`);
const httpsUrl = new RegExp(`^https://(${host})/(${part})/(${part})$`);
const repositoryError = 'Use git@host:org/repo.git or https://host/org/repo without credentials';

class WorkspaceError extends Error {}

function repositoryUrl(url: unknown) {
  if (typeof url !== 'string' || url.length > 512 || url !== url.trim()) return;
  const ssh = sshUrl.exec(url);
  const match = ssh ?? httpsUrl.exec(url);
  if (!match) return;
  const [, hostname, owner, repo] = match;
  const name = repo.replace(/\.git$/, '');
  if (name.length > 255) return;
  return { url, ssh: Boolean(ssh), name, github: hostname.toLowerCase() === 'github.com' ? `${owner}/${name}` : '' };
}

function deployKey(url: string) {
  return `${keyPath}-${createHash('sha256').update(url).digest('hex')}`;
}

function sshCommand(key: string) {
  return `/usr/bin/ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i ${key}`;
}

// Ubuntu's mv -n also exits successfully when it skips an existing destination.
const moveDirectory = `
  move() { mv -Tn -- "$1" "$2" && [ ! -e "$1" ] && [ ! -L "$1" ]; }
  if [ -n "$3" ]; then move "$2" "$3" || exit 1; fi
  if ! move "$1" "$2"; then
    if [ -n "$3" ]; then move "$3" "$2" || exit 1; fi
    exit 1
  fi
`;

export async function workspace(request: WorkspaceRequest): Promise<WorkspaceInfo> {
  const { cwd: directory, connection, env, repositoryNames } = makeGuestTools();
  const remote = env();
  const signal = AbortSignal.timeout(70_000);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);

  async function run(args: string[], error: string, { cwd = home, timeout = 5, environment = commandEnv, optional = false } = {}) {
    let output = '';
    const result = await remote.exec(args, {
      cwd, timeout, inheritEnv: false, env: environment,
      onOutput(text, _ctx, { stream }) {
        if (stream === 'stdout' && output.length <= 1024) output += text.slice(0, 1025 - output.length);
      },
    }, context);
    if (!result.ok && (result.error.code === 'timeout' || signal.aborted)) throw new WorkspaceError(`${error}: timed out`);
    if (result.ok && optional && result.value.exitCode === 1) return '';
    if (!result.ok || result.value.exitCode !== 0 || output.length > 1024) throw new WorkspaceError(error);
    return output.replace(/\n$/, '');
  }

  async function exists(path: string) {
    const result = await remote.fileInfo(path, context);
    if (result.ok) return true;
    if (result.error.code === 'not_found') return false;
    throw new WorkspaceError('Could not inspect agent workspace files');
  }

  async function occupied() {
    return Boolean(await run(['find', directory, '-mindepth', '1', '-maxdepth', '1', '-printf', '1', '-quit'], 'Could not inspect the workspace'));
  }

  async function setGlobal(setting: string, value: string) {
    await run(['git', 'config', '--global', '--replace-all', '--', setting, value], 'Could not save agent Git settings');
  }

  async function readPublicKey(path: string) {
    const output = await run(['ssh-keygen', '-y', '-P', '', '-f', path], 'Could not load the agent SSH key');
    const key = /^(ssh-ed25519 [A-Za-z0-9+/]{68})(?:[ \t]|$)/.exec(output);
    if (!key) throw new WorkspaceError('The agent SSH key is not an Ed25519 key');
    return key[1];
  }

  async function generateKey(path: string) {
    if (await exists(path)) return;
    if (await exists(`${path}.pub`)) throw new WorkspaceError('The SSH public key exists without its private key');
    await run(['mkdir', '-m', '700', '-p', '--', `${home}/.ssh`], 'Could not create the agent SSH directory');
    await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'cloud-agents', '-f', path], 'Could not generate the agent SSH key');
  }

  async function origin(path: string) {
    const file = `${path}/.git/config`;
    return await exists(file)
      ? run(['git', 'config', '--file', file, '--get', 'remote.origin.url'], 'Could not read the repository Git remote', { optional: true })
      : '';
  }

  async function archivePath(name: string) {
    await run(['mkdir', '-m', '700', '-p', '--', archiveDirectory], 'Could not create the repository archive directory');
    return `${archiveDirectory}/${name}-${randomUUID()}`;
  }

  async function move(source: string, destination: string, error: string, archive = '') {
    await run(['sh', '-c', moveDirectory, '--', source, destination, archive], error);
  }

  try {
    let generatedKey: string | undefined;
    let archived: string | undefined;
    switch (request.action) {
      case 'github-register':
      case 'github-check':
      case 'github-disconnect':
      case 'status':
        break;
      case 'generate': {
        if (request.url === undefined) {
          await generateKey(keyPath);
          await setGlobal('core.sshCommand', sshCommand(keyPath));
        } else {
          const repo = repositoryUrl(request.url);
          if (!repo?.ssh) throw new WorkspaceError('Use an SSH Git URL in the form git@host:org/repo.git');
          const key = deployKey(repo.url);
          await generateKey(key);
          generatedKey = await readPublicKey(key);
        }
        break;
      }
      case 'identity': {
        const name = request.name.trim();
        const email = request.email.trim();
        if (!name || name.length > 256 || /[<>\p{Cc}]/u.test(name)
          || email.length > 256 || !/^[^\s@<>\p{Cc}]+@[^\s@<>\p{Cc}]+$/u.test(email)) {
          throw new WorkspaceError('Enter a valid Git name and email address');
        }
        await setGlobal('user.name', name);
        await setGlobal('user.email', email);
        break;
      }
      case 'test':
      case 'clone': {
        const repo = repositoryUrl(request.url);
        if (!repo) throw new WorkspaceError(repositoryError);
        const target = request.target === undefined ? 'primary' : request.target;
        if (target !== 'primary' && target !== 'replace' && target !== 'additional') throw new WorkspaceError('Unknown repository target');
        if (target !== 'additional') {
          const app = githubInfo();
          if (app && app.repository.toLowerCase() !== repo.github.toLowerCase()) {
            throw new WorkspaceError('Disconnect the GitHub App before changing the primary repository');
          }
        }

        const destination = target === 'additional' ? `${repositoriesDirectory}/${repo.name}` : directory;
        if (request.action === 'clone') {
          if (target === 'primary' && await occupied()) throw new WorkspaceError('The workspace is not empty. Select replace to archive it first');
          if (target === 'additional' && await exists(destination)) throw new WorkspaceError('An additional repository path with this name already exists');
        }

        const environment: Record<string, string> = { ...gitEnv, GIT_ALLOW_PROTOCOL: repo.ssh ? 'ssh' : 'https' };
        const gitOptions: string[] = [];
        const cloneOptions: string[] = [];
        if (repo.ssh) {
          const key = deployKey(repo.url);
          const perRepo = await exists(key);
          if (!perRepo && !await exists(keyPath)) throw new WorkspaceError('Generate an agent SSH key first');
          environment.GIT_SSH_COMMAND = sshCommand(perRepo ? key : keyPath);
          environment.GIT_SSH_VARIANT = 'ssh';
          if (perRepo) cloneOptions.push('--config', `core.sshCommand=${environment.GIT_SSH_COMMAND}`);
        } else if (target !== 'additional' && repo.github) {
          // Git matches the credential context against this HTTPS URL. Read the rotating token only on get.
          const helper = `credential.${repo.url}.helper=!f() { if [ "$1" = get ] && [ -r /var/lib/cloud-github/token ]; then echo username=x-access-token; printf password=; cat /var/lib/cloud-github/token; echo; fi; }; f`;
          gitOptions.push('-c', helper);
          cloneOptions.push('--config', helper);
        }

        const access = repo.ssh ? 'Check the URL and SSH key access' : 'Check the URL and repository access';
        if (request.action === 'test') {
          await run(['git', ...gitOptions, 'ls-remote', '--quiet', '--', repo.url, 'HEAD'], `Could not access the repository. ${access}`, {
            cwd: '/', timeout: 15, environment,
          });
          break;
        }

        const clone = (path: string) => run(['git', ...gitOptions, 'clone', ...cloneOptions, '--', repo.url, path],
          `Could not clone the repository. ${access}`, { cwd: '/', timeout: 60, environment });
        if (target === 'primary') {
          // Git checks the destination again, including hidden entries.
          await clone(directory);
          break;
        }
        const staging = await run(['mktemp', '-d', `${home}/.cloud-agents-clone.XXXXXXXX`], 'Could not create a repository staging directory');
        try {
          await clone(staging);
          if (target === 'replace') {
            archived = await archivePath('workspace');
            await move(staging, directory, `Could not replace the workspace. Check ${archived} for preserved files`, archived);
          } else {
            await run(['mkdir', '-p', '--', repositoriesDirectory], 'Could not create the additional repositories directory');
            await move(staging, destination, 'Could not add the repository. Check for an existing path with the same name');
          }
        } finally {
          if (!signal.aborted) await run(['rm', '-rf', '--', staging], 'Could not clean the repository staging directory');
        }
        break;
      }
      case 'archive': {
        if (!(await repositoryNames()).includes(request.name)) throw new WorkspaceError('Additional repository not found');
        archived = await archivePath('repository');
        await move(`${repositoriesDirectory}/${request.name}`, archived, 'Could not archive the additional repository');
        break;
      }
      default:
        throw new WorkspaceError('Unknown workspace action');
    }

    const [name, email, rawOrigin, inUse, publicKey, names] = await Promise.all([
      run(['git', 'config', '--global', '--get', 'user.name'], 'Could not read the agent Git name', { optional: true }),
      run(['git', 'config', '--global', '--get', 'user.email'], 'Could not read the agent Git email', { optional: true }),
      origin(directory),
      occupied(),
      exists(keyPath).then(present => present ? readPublicKey(keyPath) : ''),
      repositoryNames(),
    ]);
    // Remotes from outside this setup may contain credentials. Do not return them.
    const remote = repositoryUrl(rawOrigin)?.url ?? '';
    const repositories = await Promise.all(names.map(async name => ({ name, remote: repositoryUrl(await origin(`${repositoriesDirectory}/${name}`))?.url ?? '' })));
    if (request.action === 'github-register' || request.action === 'github-check' || request.action === 'github-disconnect') {
      let githubRemote = remote;
      if (request.action === 'github-register' && request.url) {
        const repo = repositoryUrl(request.url);
        if (!repo?.github || repo.ssh) throw new WorkspaceError('Enter an HTTPS GitHub repository URL first');
        githubRemote = repo.url;
      } else if (request.action === 'github-check') {
        const app = githubInfo();
        if (app) githubRemote = `https://github.com/${app.repository}`;
      }
      await manageGitHub(request, githubRemote);
    }
    return { directory, name, email, publicKey, remote, occupied: inUse, repositories, archived, generatedKey, github: githubInfo() };
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof GitHubError) throw error;
    throw new Error(signal.aborted ? 'Workspace request timed out' : 'Could not manage the agent workspace');
  } finally {
    await connection.close().catch(() => { throw new Error('Could not close the workspace connection'); });
  }
}
