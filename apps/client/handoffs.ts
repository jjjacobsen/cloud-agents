import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allowed, lookupDevice } from './auth.ts';
import type { Handoff } from '../../packages/protocol/index.ts';

const dir = join(homedir(), '.local/state/cloud-agents-client');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(dir, 'handoffs.sqlite'));
db.exec(`CREATE TABLE IF NOT EXISTS routes (
  source TEXT NOT NULL, run TEXT NOT NULL, target TEXT NOT NULL, device TEXT NOT NULL,
  reply INTEGER NOT NULL, delivery TEXT UNIQUE, message TEXT, retry INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(source, run)
)`);

type Route = { source: string; run: string; target: string; device: string; reply: number; delivery: string; message: string };
type Delivery = { id: string; author: string; text: string; handoff?: Handoff };

function permitted({ device, source, target }: Pick<Route, 'device' | 'source' | 'target'>) {
  const sender = lookupDevice(device);
  return sender && source !== target && allowed(sender, source) && allowed(sender, target);
}

// The browser selects a recipient once. Neither the model nor a device label can grant access.
export function authorizeHandoff(source: string, run: string, target: string, device: string) {
  if (!permitted({ device, source, target })) return false;
  db.prepare('INSERT OR IGNORE INTO routes (source,run,target,device,reply) VALUES (?,?,?,?,0)').run(source, run, target, device);
  return Boolean(db.prepare('SELECT 1 FROM routes WHERE source=? AND run=? AND target=? AND device=? AND reply=0').get(source, run, target, device));
}

export function enqueueHandoff(source: string, run: string, text: string) {
  if (typeof run !== 'string' || typeof text !== 'string' || !text.trim() || text.length > 4000) return 'Invalid handoff';
  const route = db.prepare('SELECT * FROM routes WHERE source=? AND run=?').get(source, run) as Route | undefined;
  if (!route || !permitted(route)) return 'Handoff access denied';
  if (route.delivery) return 'This run already sent a handoff';
  const id = 'handoff:' + randomUUID();
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE routes SET delivery=?, message=? WHERE source=? AND run=?').run(id, text, source, run);
    if (!route.reply) db.prepare('INSERT INTO routes (source,run,target,device,reply) VALUES (?,?,?,?,1)').run(route.target, id, source, route.device);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function handoffAccepted(target: string, delivery: string) {
  db.prepare('UPDATE routes SET message=NULL WHERE target=? AND delivery=?').run(target, delivery);
}

export function startHandoffs(name: (id: string) => string | undefined, send: (target: string, job: Delivery) => boolean) {
  setInterval(() => {
    const now = Date.now();
    const pending = db.prepare('SELECT * FROM routes WHERE message IS NOT NULL ORDER BY rowid').all() as (Route & { retry: number })[];
    const busy = new Set<string>();
    for (const route of pending) {
      const { source, target, delivery, message, reply } = route;
      const sender = name(source);
      if (!sender || !name(target) || !permitted(route)) {
        handoffAccepted(target, delivery);
        continue;
      }
      if (busy.has(target)) continue;
      busy.add(target);
      if (route.retry > now) continue;
      const sent = send(target, { id: delivery, author: `${reply ? 'Reply' : 'Handoff'} from ${sender}`, text: message,
        handoff: reply ? undefined : { name: sender, reply: true } });
      if (sent) db.prepare('UPDATE routes SET retry=? WHERE delivery=?').run(now + 15000, delivery);
    }
  }, 2000).unref();
}
