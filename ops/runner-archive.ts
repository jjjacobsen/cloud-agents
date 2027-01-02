import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const source = fileURLToPath(new URL('..', import.meta.url));
const exec = promisify(execFile);

export async function runnerArchive() {
  // The installed worker tree has no dependencies or installation data.
  return (await exec('/usr/bin/tar', ['-cf', '-', '-C', source, 'apps/runner', 'packages/protocol', 'images/base', 'docs/agent'], {
    encoding: 'buffer', timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
  })).stdout;
}
