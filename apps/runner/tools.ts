import { dirname } from 'node:path';
import { BACKGROUND_CONTEXT as context, type Context } from '@earendil-works/chord/context';
import { CodingTools, createBashTool } from '@earendil-works/pi-durable/tools';
import { Connection, RemoteExecutionEnv } from '@earendil-works/pi-env';
import { getVariables } from './environment.ts';

const bash = createBashTool({
  prepare(execution) {
    // Pass values only through this shell's remote exec options, not through argv or internal commands.
    execution.env = { ...getVariables(), ...execution.env };
  },
});
const extension = { ...CodingTools, tools: CodingTools.tools!.map(tool => tool.name === bash.name ? bash : tool) };

export function makeGuestTools() {
  const cwd = '/home/agent/workspace';
  const connection = new Connection({
    // Connection appends serve --token <hex>.
    command: ['/usr/bin/sudo', '-n', '-u', 'agent', '-H', '--', '/usr/local/bin/cloud-agent-tools'],
  });
  const env = () => new RemoteExecutionEnv({ connection, id: 'pi-env:cloud-agent', cwd });
  async function git(...args: string[]) {
    let output = '';
    const result = await env().exec(['git', ...args], {
      cwd,
      env: { GIT_CEILING_DIRECTORIES: dirname(cwd) },
      timeout: 5,
      onOutput(text, _ctx, { stream }) {
        if (stream === 'stdout') output += text;
      },
    }, context);
    if (result.ok && result.value.exitCode === 0) return output.trimEnd();
  }
  return {
    cwd,
    connection,
    extension,
    env,
    async androidAttached(ctx: Context) {
      // Check as agent because cloud-runner cannot traverse the Android state directory.
      const result = await env().exec(['/usr/bin/test', '-e', '/run/cloud-android/token'], { cwd: '/', timeout: 5 }, ctx);
      if (result.ok && (result.value.exitCode === 0 || result.value.exitCode === 1)) return result.value.exitCode === 0;
    },
    async repositoryNames() {
      let output = '';
      const result = await env().exec(['sh', '-c', 'cd /home/agent && { [ ! -d repositories ] || find repositories -mindepth 2 -maxdepth 2 -name .git -printf "%P\\0"; }'], {
        cwd, timeout: 5,
        onOutput(text, _ctx, { stream }) { if (stream === 'stdout') output += text; },
      }, context);
      if (!result.ok || result.value.exitCode !== 0) throw new Error('Could not list additional repositories');
      return output.split('\0').map(path => path.slice(0, -'/.git'.length))
        .filter(name => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)).sort();
    },
    async gitStatus() {
      const output = await git('--no-optional-locks', 'status', '--porcelain=v1', '--branch');
      if (output === undefined) return;
      const [head, ...changes] = output.split('\n');
      const branch = head.replace(/^## (?:No commits yet on )?/, '').split('...')[0];
      const ahead = Number(head.match(/\bahead (\d+)/)?.[1] ?? 0);
      const behind = Number(head.match(/\bbehind (\d+)/)?.[1] ?? 0);
      let changed = 0, untracked = 0, staged = 0;
      for (const [index, worktree] of changes) {
        if (index === '?') untracked++;
        else {
          if (index !== ' ') staged++;
          if (worktree !== ' ') changed++;
        }
      }
      const status = [branch, ahead && '↑' + ahead, behind && '↓' + behind, changed && '*' + changed,
        untracked && '?' + untracked, staged && '+' + staged].filter(Boolean).join(' ');
      const origin = await git('config', '--get', 'remote.origin.url');
      if (!origin) return status;
      const path = /^(?:https?|ssh):\/\/[^\s\\]+$/i.test(origin)
        ? URL.parse(origin)?.pathname
        : origin.match(/^(?:[\w.-]+@)?(?:[\w.-]+|\[[\da-f:]+\]):([\w./~-]+)$/i)?.[1];
      const repo = path?.match(/(?:^|\/)([\w.-]+)\/?$/)?.[1].replace(/\.git$/, '');
      return repo && repo !== '.' && repo !== '..' ? `${repo} · ${status}` : status;
    },
  };
}
