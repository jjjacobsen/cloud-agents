// launchd runs this stable supervisor, not the release it may need to undo.
import { fork } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const base = import.meta.dirname;
const link = join(base, 'current');
const state = join(base, 'state.json');
const update = existsSync(state) && JSON.parse(readFileSync(state, 'utf8')).update;
const marker = join(link, '.activated');
let activating = update?.phase === 'committed' && readlinkSync(link) === update.target && !existsSync(marker);
const child = fork(join(link, 'ops/host.ts'), [process.argv[2]]);
process.on('SIGTERM', () => child.kill());
child.once('exit', code => {
  if (activating && readlinkSync(link) === update.target) {
    const previous = link + '.' + process.pid;
    symlinkSync(update.previous, previous);
    renameSync(previous, link);
  }
  process.exit(code ?? 1);
});
if (activating) {
  const timer = setTimeout(() => child.kill('SIGKILL'), 40_000);
  child.once('message', () => {
    clearTimeout(timer);
    activating = false;
    writeFileSync(marker, 'ready');
  });
}
