import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import type { WorkspaceInfo, WorkspaceRequest } from '../../packages/protocol/index.ts';
import { GitHubError, githubInfo, manageGitHub } from './github.ts';
import { makeGuestTools } from './tools.ts';

const home = '/home/agent';
const keyPath = `${home}/.ssh/cloud-agents_ed25519`;
const sshCommand = `/usr/bin/ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -i ${keyPath}`;
const commandEnv = { HOME: home, PATH: '/usr/bin:/bin' };
const gitSshEnv = {
  ...commandEnv,
  GIT_ALLOW_PROTOCOL: 'ssh',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_SSH_COMMAND: sshCommand,
  GIT_SSH_VARIANT: 'ssh',
  GIT_TERMINAL_PROMPT: '0',
};

class WorkspaceError extends Error {}

function sshUrl(value: unknown) {
  return typeof value === 'string' && value.length <= 512 && value === value.trim()
    && /^git@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*:[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.git$/.test(value);
}

export async function workspace(request: WorkspaceRequest): Promise<WorkspaceInfo> {
  if ((request.action === 'test' || request.action === 'clone') && !sshUrl(request.url)) {
    throw new Error('Use an SSH Git URL in the form git@host:org/repo.git');
  }
  const { cwd: directory, connection, env } = makeGuestTools();
  const remote = env();
  const signal = AbortSignal.timeout(70_000);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);

  async function run(args: string[], error: string, { cwd = directory, timeout = 5, ssh = false, optional = false } = {}) {
    let output = '';
    const result = await remote.exec(args, {
      cwd, timeout, inheritEnv: false, env: ssh ? gitSshEnv : commandEnv,
      onOutput(text, _ctx, { stream }) {
        if (stream === 'stdout' && output.length < 1024) output += text.slice(0, 1024 - output.length);
      },
    }, context);
    if (!result.ok && (result.error.code === 'timeout' || signal.aborted)) throw new WorkspaceError(`${error}: timed out`);
    if (result.ok && optional && result.value.exitCode === 1) return '';
    if (!result.ok || result.value.exitCode !== 0) throw new WorkspaceError(error);
    return output.replace(/\n$/, '');
  }

  async function exists(path: string) {
    const result = await remote.fileInfo(path, context);
    if (result.ok) return true;
    if (result.error.code === 'not_found') return false;
    throw new WorkspaceError('Could not inspect agent workspace files');
  }

  async function occupied() {
    return Boolean(await run(['find', '.', '-mindepth', '1', '-maxdepth', '1', '-printf', '1', '-quit'], 'Could not inspect the workspace'));
  }

  async function setGlobal(setting: string, value: string) {
    await run(['git', 'config', '--global', '--replace-all', '--', setting, value], 'Could not save agent Git settings');
  }

  try {
    let hasKey = await exists(keyPath);
    if (request.action === 'generate' && !hasKey) {
      if (await exists(`${keyPath}.pub`)) throw new WorkspaceError('The SSH public key exists without its private key');
      await run(['mkdir', '-m', '700', '-p', '--', `${home}/.ssh`], 'Could not create the agent SSH directory');
      await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'cloud-agents', '-f', keyPath], 'Could not generate the agent SSH key');
      hasKey = true;
    }
    let publicKey = '';
    if (hasKey) {
      const output = await run(['ssh-keygen', '-y', '-P', '', '-f', keyPath], 'Could not load the agent SSH key');
      const key = /^(ssh-ed25519 [A-Za-z0-9+/]{68})(?:[ \t]|$)/.exec(output);
      if (!key) throw new WorkspaceError('The agent SSH key is not an Ed25519 key');
      publicKey = key[1];
    }

    switch (request.action) {
      case 'github-register':
      case 'github-check':
      case 'github-disconnect':
      case 'status':
        break;
      case 'generate':
        await setGlobal('core.sshCommand', sshCommand);
        break;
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
        if (!publicKey) throw new WorkspaceError('Generate an agent SSH key first');
        await run(['git', 'ls-remote', '--quiet', '--', request.url, 'HEAD'], 'Could not access the repository. Check the URL and the SSH key access', {
          cwd: '/', timeout: 15, ssh: true,
        });
        break;
      case 'clone':
        if (await occupied()) throw new WorkspaceError('The workspace is not empty');
        if (!publicKey) throw new WorkspaceError('Generate an agent SSH key first');
        // Git checks the destination again, including hidden entries.
        await run(['git', 'clone', '--', request.url, '.'], 'Could not clone the repository. Check the URL and the SSH key access', { timeout: 60, ssh: true });
        break;
      default:
        throw new WorkspaceError('Unknown workspace action');
    }

    const [name, email, origin, inUse] = await Promise.all([
      run(['git', 'config', '--global', '--get', 'user.name'], 'Could not read the agent Git name', { optional: true }),
      run(['git', 'config', '--global', '--get', 'user.email'], 'Could not read the agent Git email', { optional: true }),
      exists('.git').then(present => present
        ? run(['git', '--git-dir=.git', 'config', '--local', '--get', 'remote.origin.url'], 'Could not read the workspace Git remote', { optional: true })
        : ''),
      occupied(),
    ]);
    // A remote from outside this setup may contain credentials. Do not return it.
    const remote = sshUrl(origin) ? origin : '';
    if (request.action === 'github-register' || request.action === 'github-check' || request.action === 'github-disconnect') {
      await manageGitHub(request, remote);
    }
    return { directory, name, email, publicKey, remote, occupied: inUse, github: githubInfo() };
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof GitHubError) throw error;
    throw new Error(signal.aborted ? 'Workspace request timed out' : 'Could not manage the agent workspace');
  } finally {
    await connection.close().catch(() => { throw new Error('Could not close the workspace connection'); });
  }
}
