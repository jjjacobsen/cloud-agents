import { CodingTools } from '@earendil-works/pi-durable/tools';
import { Connection, RemoteExecutionEnv } from '@earendil-works/pi-env';

export function makeCodingTools() {
  const cwd = '/home/agent/workspace';
  const connection = new Connection({
    // Connection appends serve --token <hex>.
    command: ['/usr/bin/sudo', '-n', '-u', 'agent', '-H', '--', '/usr/local/bin/cloud-agent-tools'],
  });
  return {
    cwd,
    connection,
    extension: CodingTools,
    env: () => new RemoteExecutionEnv({ connection, id: 'pi-env:cloud-agent', cwd }),
  };
}
