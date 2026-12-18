import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';

const [provider, modelId] = process.argv.slice(2);
const models = builtinModels();
if (!provider || !modelId || !models.getModel(provider, modelId)) {
  throw new Error('Usage: node login.ts <provider> <modelId>');
}
const cwd = join(homedir(), '.config/cloud-agents');
mkdirSync(cwd, { recursive: true, mode: 0o700 });
const cli = join(import.meta.dirname, 'node_modules/.bin/pi-ai');
execFileSync(process.execPath, [cli, 'login', provider], { cwd, stdio: 'inherit' });
writeFileSync(join(cwd, 'model.json'), JSON.stringify({ provider, modelId }, null, 2));
console.log('Restart the runner to use the selected model');
