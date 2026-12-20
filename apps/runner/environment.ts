import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { EnvironmentRequest, EnvironmentResult } from '../../packages/protocol/media.ts';

const stateDir = join(homedir(), '.local/state/cloud-agents');
const path = join(stateDir, 'environment.json');
const reserved = new Set([
  'HOME', 'PATH', 'SHELL', 'USER', 'LOGNAME', 'PWD', 'OLDPWD', 'UID', 'EUID', 'SHLVL',
  'TMPDIR', 'TMP', 'TEMP', 'IFS', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'CDPATH', 'GLOBIGNORE', 'PS4', 'PROMPT_COMMAND',
  'NODE_OPTIONS', 'NODE_PATH', 'GLIBC_TUNABLES', 'GCONV_PATH', 'LOCPATH', 'NLSPATH', '__proto__',
]);

export function getVariables(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Could not read the agent environment');
  }
}

export function getVariable(name: string): string | undefined {
  const variables = getVariables();
  return Object.hasOwn(variables, name) ? variables[name] : undefined;
}

function save(text: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function environment(request: EnvironmentRequest): EnvironmentResult {
  try {
    const variables = getVariables();
    if (request.action !== 'list') {
      const { name } = request;
      if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) {
        return { error: 'Enter a valid environment variable name' };
      }
      if (reserved.has(name) || /^(?:BASH_|LD_|DYLD_|MALLOC_|SUDO_)/.test(name)) {
        return { error: 'This environment variable is reserved' };
      }
      if (request.action === 'set') {
        if (typeof request.value !== 'string' || request.value.includes('\0')) {
          return { error: 'Enter a value without NUL characters' };
        }
        variables[name] = request.value;
      } else if (request.action === 'remove') {
        if (!Object.hasOwn(variables, name)) return { names: Object.keys(variables).sort() };
        delete variables[name];
      } else {
        return { error: 'Unknown environment action' };
      }
      const text = JSON.stringify(variables);
      if (Buffer.byteLength(text) > 64 * 1024) return { error: 'The agent environment exceeds 64 KiB' };
      save(text);
    }
    return { names: Object.keys(variables).sort() };
  } catch {
    return { error: 'Could not manage the agent environment' };
  }
}
