import { dirname } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Connection, RemoteExecutionEnv } from '@earendil-works/pi-env';

export function makeGuestTools() {
  const cwd = '/home/agent/workspace';
  const connection = new Connection({
    // Connection appends serve --token <hex>.
    command: ['/usr/bin/sudo', '-n', '-u', 'agent', '-H', '--', '/usr/local/bin/cloud-agent-tools'],
  });
  const env = () => new RemoteExecutionEnv({ connection, id: 'pi-env:cloud-agent', cwd });
  return {
    cwd,
    connection,
    extension: CodingTools,
    env,
    async gitStatus() {
      let output = '';
      const result = await env().exec(['git', '--no-optional-locks', 'status', '--porcelain=v1', '--branch'], {
        cwd,
        env: { GIT_CEILING_DIRECTORIES: dirname(cwd) },
        timeout: 5,
        onOutput(text, _ctx, { stream }) {
          if (stream === 'stdout') output += text;
        },
      }, context);
      if (!result.ok || result.value.exitCode !== 0) return;
      const [head, ...changes] = output.trimEnd().split('\n');
      return { branch: head.replace(/^## /, '').split('...')[0], changes };
    },
  };
}
