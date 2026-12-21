import { existsSync, readFileSync } from 'node:fs';

const file = new URL('./REVISION', import.meta.url);
export const revision = existsSync(file) ? readFileSync(file, 'utf8').trim() : 'unknown';
