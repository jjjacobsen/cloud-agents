import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const [action, host, value] = process.argv.slice(2);
if (process.argv.length !== 5 || host.length > 32 || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(host)?.[0] !== host) {
  throw new Error('Expected provision HOST_ID PRIVATE_KEY_PATH or trust HOST_ID PUBLIC_KEY');
}

if (action === 'provision') {
  // Each worker keeps its own private key in its existing private state directory.
  if (!existsSync(value)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(value, privateKey.export({ format: 'der', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  }
  const key = createPrivateKey({ key: readFileSync(value), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 relay key');
  const publicKey = createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');
  console.log(`cloud-agents-relay-key ${host} ${publicKey}`);
} else if (action === 'trust') {
  const der = Buffer.from(value, 'base64');
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ed25519' || key.export({ format: 'der', type: 'spki' }).toString('base64') !== value) {
    throw new Error('Expected an Ed25519 public relay key in base64 SPKI format');
  }
  const dir = join(homedir(), '.config/cloud-agents/broker-relays');
  const path = join(dir, host + '.pub');
  if (!existsSync(path) || !readFileSync(path).equals(der)) {
    process.umask(0o077);
    mkdirSync(dir, { recursive: true });
    const stage = mkdtempSync(join(dir, '.key-'));
    const file = join(stage, 'public');
    try {
      writeFileSync(file, der);
      renameSync(file, path);
    } finally {
      rmSync(stage, { recursive: true });
    }
  }
} else {
  throw new Error('Expected provision or trust');
}
