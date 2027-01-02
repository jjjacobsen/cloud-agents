import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const action = process.argv[2];
if (process.platform !== 'linux' || (action !== 'update' && action !== 'upgrade')) {
  throw new Error('Run mise run update or mise run upgrade from the Linux operator checkout');
}

const path = join(homedir(), '.config/cloud-agents/deploy.json');
type Hosts = Record<string, string>;
const { web, hosts = {}, proxmoxHosts = {}, kvmHosts = {} }: { web?: string; hosts?: Hosts; proxmoxHosts?: Hosts; kvmHosts?: Hosts } =
  existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
const workers = [...Object.entries(hosts).map(([id, host]) => ({ id, host, installer: 'enable-mac.sh' })),
  ...Object.entries(proxmoxHosts).map(([id, host]) => ({ id, host, installer: 'enable-proxmox.sh' })),
  ...Object.entries(kvmHosts).map(([id, host]) => ({ id, host: host === 'local' ? undefined : host, installer: 'enable-kvm.sh' }))];
if (new Set(workers.map(({ id }) => id)).size !== workers.length) throw new Error('Each host ID can belong to only one worker');

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";
function run(host: string | undefined, script: string, args: string[], input?: Buffer, timeout?: number, capture = false) {
  const command = ['bash', '-c', script, '--', ...args];
  const [program, ...params] = host === undefined ? command : [
    'ssh', '-T', '-a', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '--', host, command.map(quote).join(' '),
  ];
  const result = spawnSync(program, params, { input, timeout, encoding: 'utf8', stdio: [input ? 'pipe' : 'ignore', capture ? 'pipe' : 'inherit', 'inherit'] });
  if (capture && result.stdout) process.stdout.write(result.stdout);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed: ${result.status ?? result.signal}`);
  return result.stdout;
}

function pauseBackupSchedules(pause: boolean) {
  // Keep the marker outside the deployed tree so it survives a web restart.
  run(web, `
    set -euo pipefail
    state="$HOME/.local/state/cloud-agents-client"
    if [[ $1 == pause ]]; then
      mkdir -p -m 700 -- "$state"
      mkdir -- "$state/deploying"
    else
      rmdir -- "$state/deploying"
    fi
  `, [pause ? 'pause' : 'resume']);
}

function operator(request: 'check' | 'update' | 'upgrade') {
  run(web, `
    set -euo pipefail
    socket="$HOME/.local/state/cloud-agents-client/operator.sock"
    if [[ $1 == check && ! -S $socket ]]; then exit 0; fi
    export PATH="$HOME/.local/bin:$PATH"
    cd -P "$HOME/.local/share/cloud-agents-client/current"
    export MISE_TRUSTED_CONFIG_PATHS="$PWD"
    exec "$(mise which node)" --input-type=module -e ${quote(String.raw`
      import { createConnection } from 'node:net';
      import { createInterface } from 'node:readline';
      const [path, request] = process.argv.slice(1);
      const socket = createConnection(path);
      socket.setTimeout(50 * 60_000, () => socket.destroy(new Error('No maintenance response. Check host and VM status')));
      socket.once('connect', () => socket.write(request + '\n'));
      let last;
      for await (const line of createInterface({ input: socket })) {
        console.log(line);
        last = line;
      }
      if (last !== 'OK') {
        if (!last?.startsWith('ERROR ')) console.error('Missing operator success response');
        process.exitCode = 1;
      }
    `)} -- "$socket" "$1"
  `, [request]);
}

function trustRelay(id: string, output: string) {
  const prefix = `cloud-agents-relay-key ${id} `;
  const announcements = output.split(/\r?\n/).filter(line => line.startsWith(prefix));
  if (announcements.length !== 1) throw new Error(`Expected one public relay key from ${id}`);
  run(web, `
    set -euo pipefail
    export PATH="$HOME/.local/bin:$PATH"
    cd -P "$HOME/.local/share/cloud-agents-client/current"
    export MISE_TRUSTED_CONFIG_PATHS="$PWD"
    exec "$(mise which node)" ops/relay-key.ts trust "$1" "$2"
  `, [id, announcements[0].slice(prefix.length)]);
}

function deploy() {
  operator('check');
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const archive = (...paths: string[]) => execFileSync('git', ['archive', revision, '--', ...paths], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const deployWeb = execFileSync('git', ['show', `${revision}:ops/deploy-web.sh`], { encoding: 'utf8' });
  run(web, deployWeb, [revision], archive('apps/client', 'apps/runner', 'packages/protocol', 'ops', 'mise.toml'));
  if (workers.length) {
    const source = archive('ops', 'apps/runner', 'images/base', 'packages/protocol', 'docs/agent', 'mise.toml');
    for (const { id, host, installer } of workers) {
      const output = run(host, `
        set -euo pipefail
        stage=$(mktemp -d "\${TMPDIR:-/tmp}/cloud-agents.XXXXXXXX")
        trap 'rm -rf -- "$stage"' EXIT
        tar -xf - -C "$stage"
        cd "$stage"
        printf '%s\n' "$1" > packages/protocol/REVISION
        if [[ $3 == enable-kvm.sh && $EUID != 0 ]]; then
          sudo -n -- /bin/bash "$PWD/ops/$3" --refresh-host "$2"
        else
          bash "ops/$3" --refresh-host "$2"
        fi
      `, [revision, id, installer], source, installer === 'enable-kvm.sh' ? 10 * 60_000 : undefined, true);
      trustRelay(id, output);
    }
  }
}

function upgradeBubbleTerm() {
  run(web, `
    set -euo pipefail
    relay="$HOME/.local/bin/bubbleterm-relay"
    if [[ ! -f $relay || ! -x $relay ]]; then exit 0; fi
    export PATH="$HOME/.local/bin:$PATH"
    if ! timeout -k 5s 5m bash -euc ${quote(`
      cd "$HOME/Projects/bubbleterm"
      [[ -e .git ]] || { echo 'Expected a Git checkout at ~/Projects/bubbleterm' >&2; exit 1; }
      [[ -z $(git status --porcelain) ]] || { echo 'BubbleTerm checkout has local changes' >&2; exit 1; }
      GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false GIT_SSH_COMMAND='ssh -o BatchMode=yes' \\
        git -c credential.interactive=false pull --ff-only --no-rebase
      export MISE_TRUSTED_CONFIG_PATHS="$PWD"
      mise run install-cli
      "$HOME/.local/bin/bubbleterm" help >/dev/null
      install -m 700 -- "$HOME/.local/share/cloud-agents-client/current/ops/bubbleterm-relay" "$1"
    `)} -- "$relay" </dev/null; then
      echo 'BubbleTerm relay upgrade failed or timed out. Cloud Agents upgrade finished.' >&2
      exit 1
    fi
    echo 'BubbleTerm: CLI and relay updated'
  `, []);
}

pauseBackupSchedules(true);
try {
  deploy();
  operator(action);
} finally {
  pauseBackupSchedules(false);
}
if (action === 'upgrade') upgradeBubbleTerm();
