import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BackupSchedule, BackupScheduleStatus } from '../../packages/protocol/backups.ts';
import { settingsStore } from './settings.ts';

const day = 86_400_000;
const retryDelay = 60 * 60_000;
const deploying = join(homedir(), '.local/state/cloud-agents-client/deploying');
export const installationScheduleId = '@installation';

export function backupDeploymentActive() {
  return existsSync(deploying);
}
type Row = {
  id: string; config: string; rolling: string; due: number | null; last: number | null;
  error: string | null; retry: number; attempts: number; active: number;
};
const running = new Set<string>();

function formatFor(timezone: string) {
  return new Intl.DateTimeFormat('en', {
    timeZone: timezone, calendar: 'gregory', hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  });
}

function anchorFor(start: string) {
  return Date.parse(`${start}T00:00:00Z`);
}

function validate(body: Record<string, unknown>): BackupSchedule {
  const { enabled, mode, frequency, days, start, weekday, time, timezone } = body;
  if (typeof enabled !== 'boolean' || (mode !== 'replace' && mode !== 'keep') || (frequency !== 'days' && frequency !== 'weekly')) {
    throw new Error('Invalid backup schedule');
  }
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) throw new Error('Use 1 to 365 days');
  if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new Error('Choose a weekday');
  if (typeof start !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(start) || start.startsWith('0000') ||
      !Number.isFinite(anchorFor(start)) || new Date(anchorFor(start)).toISOString().slice(0, 10) !== start) {
    throw new Error('Choose a valid start date');
  }
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Choose a time in HH:MM format');
  if (typeof timezone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+/-]{0,127}$/.test(timezone)) throw new Error('Use an IANA time zone');
  try { formatFor(timezone); } catch { throw new Error('Use an IANA time zone'); }
  return { enabled, mode, frequency, days, start, weekday, time, timezone };
}

function nextAt(schedule: BackupSchedule, after: number) {
  const format = formatFor(schedule.timezone);
  function wall(at: number) {
    const parts = Object.fromEntries(format.formatToParts(at).map(part => [part.type, Number(part.value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  }
  const firstDay = Math.floor(wall(after) / day) * day;
  const [hour, minute] = schedule.time.split(':').map(Number);
  const clock = (hour * 60 + minute) * 60_000;
  const interval = schedule.frequency === 'days' ? schedule.days : 7;
  const anchor = anchorFor(schedule.start);
  let date = schedule.frequency === 'days'
    ? anchor + Math.max(0, Math.ceil((firstDay - anchor) / (interval * day))) * interval * day
    : firstDay + (schedule.weekday - new Date(firstDay).getUTCDay() + 7) % 7 * day;
  for (; ; date += interval * day) {
    const target = date + clock;
    // Test both offsets around a change. Skip a missing time and use the first instance of a repeated time.
    const candidates = [-day, 0, day].map(delta => {
      const probe = target + delta;
      return target - (wall(probe) - probe);
    }).filter(at => wall(at) === target);
    const next = Math.min(...candidates);
    if (Number.isFinite(next) && next > after) return next;
  }
}

export function canScheduleBackup(id: string) {
  return Boolean(settingsStore().prepare('SELECT 1 FROM agents JOIN machines USING (id) WHERE id = ? AND retired = 0').get(id));
}

export function backupScheduleStatus(id: string): BackupScheduleStatus {
  const row = settingsStore().prepare('SELECT * FROM backup_schedules WHERE id = ?').get(id) as Row | undefined;
  if (!row) return { schedule: null };
  return {
    schedule: JSON.parse(row.config), next: row.due === null ? undefined : Math.max(row.due, row.retry),
    last: row.last ?? undefined, error: row.error ?? undefined, running: running.has(id),
  };
}

export function saveBackupSchedule(id: string, body: Record<string, unknown>): BackupScheduleStatus {
  const schedule = validate(body);
  const db = settingsStore();
  const previous = backupScheduleStatus(id).schedule;
  const changed = !previous || previous.enabled !== schedule.enabled || previous.frequency !== schedule.frequency ||
    previous.timezone !== schedule.timezone || previous.time !== schedule.time || (schedule.frequency === 'days'
      ? previous.start !== schedule.start || previous.days !== schedule.days : previous.weekday !== schedule.weekday);
  const config = JSON.stringify(schedule);
  if (changed) {
    const due = schedule.enabled ? nextAt(schedule, Date.now()) : null;
    db.prepare(`INSERT INTO backup_schedules (id, config, rolling, due) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET config = excluded.config, due = excluded.due, attempts = 0, retry = 0, active = 0`)
      .run(id, config, randomUUID(), due);
  } else db.prepare('UPDATE backup_schedules SET config = ? WHERE id = ?').run(config, id);
  return backupScheduleStatus(id);
}

type Start = (id: string, rolling: string | undefined, begin: () => void, done: (error?: string) => void) => boolean;

export function startBackupSchedules(start: Start) {
  const db = settingsStore();
  const ready = db.prepare('SELECT * FROM backup_schedules WHERE active = 1 OR (due <= ? AND retry <= ?) ORDER BY due, id');
  const began = db.prepare('UPDATE backup_schedules SET attempts = attempts + 1, active = 1 WHERE id = ?');
  const failed = db.prepare('UPDATE backup_schedules SET error = ?, retry = ?, active = 0 WHERE id = ?');
  const complete = db.prepare(`UPDATE backup_schedules SET last = coalesce(?, last), error = ?, due = ?,
    retry = ?, attempts = 0, active = 0 WHERE id = ?`);
  function poll() {
    if (backupDeploymentActive()) return;
    const now = Date.now();
    for (const row of ready.all(now, now) as Row[]) {
      const { id } = row;
      if (running.has(id)) continue;
      const schedule = JSON.parse(row.config) as BackupSchedule;
      function done(error?: string) {
        const now = Date.now();
        const retry = error ? now + retryDelay : 0;
        if (error && row.attempts < 2) failed.run(error.slice(0, 256), retry, id);
        else complete.run(error ? null : now, error?.slice(0, 256) ?? null, nextAt(schedule, now), retry, id);
        running.delete(id);
      }
      if (row.active) done('The web service restarted before the backup finished');
      else start(id, schedule.mode === 'replace' ? row.rolling : undefined, () => {
        began.run(id);
        row.attempts++;
        running.add(id);
      }, done);
    }
  }
  setInterval(poll, 5000).unref();
}
