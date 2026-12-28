import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { handoffLimit, type Handoff } from '../../packages/protocol/index.ts';
import { allowed, lookupDevice } from './auth.ts';

const dir = join(homedir(), '.local/state/cloud-agents-client');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(join(dir, 'handoffs.sqlite'));
db.exec(`CREATE TABLE IF NOT EXISTS routes (
  source TEXT NOT NULL, run TEXT NOT NULL, target TEXT NOT NULL, device TEXT NOT NULL,
  step INTEGER NOT NULL, delivery TEXT UNIQUE, digest TEXT, message TEXT, retry INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(source, run)
)`);
const end = 2 * handoffLimit;
// Existing deliveries keep their one-exchange limit.
if (db.prepare('PRAGMA table_info(routes)').all().some(column => column.name === 'reply')) {
  db.exec(`BEGIN;
    ALTER TABLE routes RENAME COLUMN reply TO step;
    ALTER TABLE routes ADD COLUMN digest TEXT;
    UPDATE routes SET step = step + ${end - 2};
    COMMIT;`);
}

type Route = { source: string; run: string; target: string; device: string; step: number; delivery: string | null; digest: string | null; message: string | null; retry: number };
type Delivery = { id: string; author: string; text: string; handoff: Handoff };

function permitted({ device, source, target }: Pick<Route, 'device' | 'source' | 'target'>) {
  const sender = lookupDevice(device);
  return sender && source !== target && allowed(sender, source) && allowed(sender, target);
}

// The browser selects a recipient once. A delivered prompt can only return to its sender.
export function authorizeHandoff(source: string, run: string, target: string, device: string) {
  if (run.startsWith('handoff:') || !permitted({ device, source, target })) return false;
  db.prepare('INSERT OR IGNORE INTO routes (source,run,target,device,step) VALUES (?,?,?,?,0)').run(source, run, target, device);
  return Boolean(db.prepare('SELECT 1 FROM routes WHERE source=? AND run=? AND target=? AND device=? AND step=0').get(source, run, target, device));
}

export function enqueueHandoff(source: string, run: string, text: string) {
  if (typeof run !== 'string' || typeof text !== 'string' || !text.trim() || text.length > 4000) return 'Invalid handoff';
  const route = db.prepare('SELECT * FROM routes WHERE source=? AND run=?').get(source, run) as Route | undefined;
  if (!route || !permitted(route)) return 'Handoff access denied';
  const digest = createHash('sha256').update(text).digest('hex');
  if (route.delivery) return route.digest === digest || route.message === text ? undefined : 'This turn already sent a handoff';
  const id = 'handoff:' + randomUUID();
  const step = route.step + 1;
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE routes SET delivery=?, digest=?, message=? WHERE source=? AND run=?').run(id, digest, text, source, run);
    if (step < end) db.prepare('INSERT INTO routes (source,run,target,device,step) VALUES (?,?,?,?,?)').run(route.target, id, source, route.device, step);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function hasPendingHandoff(target: string) {
  return db.prepare('SELECT 1 FROM routes WHERE target = ? AND message IS NOT NULL LIMIT 1').get(target);
}

export function handoffAccepted(target: string, delivery: string) {
  db.prepare('UPDATE routes SET message=NULL WHERE target=? AND delivery=?').run(target, delivery);
}

export function startHandoffs(name: (id: string) => string | undefined, send: (target: string, job: Delivery) => boolean) {
  setInterval(() => {
    const now = Date.now();
    const pending = db.prepare('SELECT * FROM routes WHERE message IS NOT NULL ORDER BY rowid').all() as (Route & { delivery: string; message: string })[];
    const busy = new Set<string>();
    for (const route of pending) {
      const { source, target, delivery, message, step } = route;
      const sender = name(source);
      if (!sender || !name(target) || !permitted(route)) {
        db.prepare('UPDATE routes SET message=NULL, digest=NULL WHERE delivery=?').run(delivery);
        continue;
      }
      if (busy.has(target)) continue;
      busy.add(target);
      if (route.retry > now) continue;
      const label = step % 2 ? 'Reply' : route.run.startsWith('handoff:') ? 'Follow-up' : 'Handoff';
      const sent = send(target, { id: delivery, author: `${label} from ${sender}`, text: message, handoff: { name: sender, step: step + 1 } });
      if (sent) db.prepare('UPDATE routes SET retry=? WHERE delivery=?').run(now + 15000, delivery);
    }
  }, 2000).unref();
}
