import type { BackupSchedule as Schedule, BackupScheduleStatus as BackupStatus } from '../../../packages/protocol/backups.ts';
import { enhanceSelect, refreshSelect } from './controls.ts';

type Draft = Omit<Schedule, 'days'> & { days: string; clock?: { value: string; period: string } };

const editors = new WeakMap<HTMLElement, { id?: string; refresh: () => Promise<void> }>();
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set(['UTC', localZone, ...Intl.supportedValuesOf('timeZone')])].sort();
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const clockPattern = /^(0?[1-9]|1[0-2]):([0-5][0-9])$/;
let titleId = 0;

function same(a: Schedule | Draft, b: Schedule | Draft) {
  return a.enabled === b.enabled && a.mode === b.mode && a.frequency === b.frequency &&
    String(a.days) === String(b.days) && a.start === b.start && a.weekday === b.weekday &&
    a.time === b.time && a.timezone === b.timezone;
}

function text(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

export function setupBackupSchedule(section: HTMLElement, id?: string) {
  const editor = editors.get(section);
  if (editor && editor.id === id) {
    void editor.refresh();
    return;
  }

  const key = `cloud-agents-backup-schedule:${id ?? '@installation'}`;
  const path = id === undefined ? '/api/installation-backups/schedule' : `/api/backup-schedule/${encodeURIComponent(id)}`;
  const title = `backup-schedule-title-${++titleId}`;
  const now = new Date();
  const start = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const defaults: Schedule = {
    enabled: false, mode: 'replace', frequency: 'days', days: 1, start,
    weekday: now.getDay(), time: '03:00', timezone: localZone,
  };

  section.classList.add('settings-card', 'backup-schedule');
  section.setAttribute('aria-labelledby', title);
  section.innerHTML = `
    <header><h3 id="${title}">${id === undefined ? 'Full backup schedule' : 'Backups'}</h3>${id === undefined ? '' : '<a href="/settings/backups">View archives</a>'}</header>
    <form method="post">
      <label class="backup-schedule-toggle"><input type="checkbox" name="enabled" disabled>${id === undefined ? 'Schedule full backups' : 'Schedule VM backups'}</label>
      <fieldset disabled>
        <label>Frequency<select name="frequency"><option value="days">Every N days</option><option value="weekly">Weekly</option></select></label>
        <label>Retention<select name="mode"><option value="replace">Replace rolling backup only</option><option value="keep">Keep all scheduled backups</option></select></label>
        <label>Days between backups<input name="days" type="number" min="1" max="365" step="1" required></label>
        <label>Start date<input name="start" type="date" min="0001-01-01" max="9999-12-31" required></label>
        <label>Day of week<select name="weekday">${weekdays.map((day, index) => `<option value="${index}">${day}</option>`).join('')}</select></label>
        <div class="backup-schedule-time">
          <label>Time<input name="time" type="text" pattern="${clockPattern.source.slice(1, -1)}" title="Enter a time such as 3:00" placeholder="h:mm" autocomplete="off" required></label>
          <select name="period" aria-label="AM or PM"><option>AM</option><option>PM</option></select>
        </div>
        <label>Time zone<select name="timezone" required data-select-search></select></label>
      </fieldset>
      <div class="save-actions"><button type="submit" disabled>Save schedule</button><p class="save-status" role="status">Loading…</p></div>
      <div class="backup-schedule-history save-status" role="status">
        <p data-next></p><p data-last></p><p data-backup-error class="error"></p>
      </div>
    </form>`;

  const get = <T extends HTMLElement>(selector: string) => section.querySelector<T>(selector)!;
  const form = get<HTMLFormElement>('form');
  const fields = get<HTMLFieldSetElement>('fieldset');
  const enabled = get<HTMLInputElement>('[name="enabled"]');
  const mode = get<HTMLSelectElement>('[name="mode"]');
  const frequency = get<HTMLSelectElement>('[name="frequency"]');
  const days = get<HTMLInputElement>('[name="days"]');
  const date = get<HTMLInputElement>('[name="start"]');
  const weekday = get<HTMLSelectElement>('[name="weekday"]');
  const time = get<HTMLInputElement>('[name="time"]');
  const period = get<HTMLSelectElement>('[name="period"]');
  const timezone = get<HTMLSelectElement>('[name="timezone"]');
  const save = get<HTMLButtonElement>('button[type="submit"]');
  const feedback = get('.save-actions .save-status');
  const next = get('[data-next]');
  const last = get('[data-last]');
  const error = get('[data-backup-error]');
  const selects = [...fields.querySelectorAll('select')];
  timezone.append(...zones.map(zone => new Option(zone)));
  for (const select of selects) enhanceSelect(select);
  const weekdayField = weekday.parentElement!;

  let saved: Schedule | undefined;
  let saving = false;
  let request: AbortController | undefined;
  let loadMessage = true;
  let timer: number | undefined;
  const current = () => editors.get(section)?.refresh === refresh;
  const visible = () => current() && section.isConnected && !section.closest('[hidden]');

  function addZone(zone: string) {
    if (zone && ![...timezone.options].some(option => option.value === zone)) timezone.add(new Option(zone));
  }

  function setSelect(select: HTMLSelectElement, value: string) {
    if (select.value === value) return;
    select.value = value;
    refreshSelect(select);
  }

  function fill(value: Draft | Schedule) {
    const [hour, minute] = value.time.split(':');
    const clock = 'clock' in value && value.clock;
    enabled.checked = value.enabled;
    days.value = String(value.days);
    date.value = value.start;
    time.value = clock ? clock.value : minute ? `${Number(hour) % 12 || 12}:${minute}` : '';
    if (clock) addZone(value.timezone);
    setSelect(mode, value.mode);
    setSelect(frequency, value.frequency);
    setSelect(weekday, String(value.weekday));
    setSelect(period, clock ? clock.period : Number(hour) >= 12 ? 'PM' : 'AM');
    setSelect(timezone, value.timezone);
  }

  function read() {
    const match = clockPattern.exec(time.value);
    const hour = match && Number(match[1]) % 12 + (period.value === 'PM' ? 12 : 0);
    return {
      enabled: enabled.checked, mode: mode.value as Schedule['mode'], frequency: frequency.value as Schedule['frequency'],
      days: days.value, start: date.value, weekday: Number(weekday.value),
      time: match ? `${String(hour).padStart(2, '0')}:${match[2]}` : '', timezone: timezone.value,
    };
  }

  function snapshot(draft = read()) {
    return JSON.stringify({ ...draft, clock: { value: time.value, period: period.value } });
  }

  function payload(): Schedule {
    const draft = read();
    const baseline = saved!;
    if (!draft.enabled) return { ...baseline, enabled: false };
    return {
      ...draft,
      days: draft.frequency === 'days' ? Number(draft.days) : baseline.days,
      start: draft.frequency === 'days' ? draft.start : baseline.start,
      weekday: draft.frequency === 'weekly' ? draft.weekday : baseline.weekday,
    };
  }

  function update() {
    enabled.disabled = !saved;
    const disabled = !saved || !enabled.checked;
    const weekly = frequency.value === 'weekly';
    days.disabled = date.disabled = days.parentElement!.hidden = date.parentElement!.hidden = weekly;
    weekday.disabled = weekdayField.hidden = !weekly;
    if (fields.disabled !== disabled) {
      fields.disabled = disabled;
      for (const select of selects) refreshSelect(select);
    }
    save.disabled = saving || !saved || same(payload(), saved);
  }

  function message(value: string, failed = false) {
    feedback.toggleAttribute('data-error', failed);
    text(feedback, value);
  }

  function render(data: BackupStatus, submitted?: string) {
    const baseline = data.schedule ?? defaults;
    addZone(baseline.timezone);
    const draft = sessionStorage.getItem(key);
    if (draft === null || draft === submitted || same(JSON.parse(draft) as Draft, baseline)) {
      if (!same(read(), baseline)) fill(baseline);
      sessionStorage.removeItem(key);
    }
    saved = baseline;
    const format = new Intl.DateTimeFormat(undefined, {
      timeZone: baseline.timezone, year: 'numeric', month: 'short', day: 'numeric',
      hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
    });
    const due = data.next !== undefined && data.next <= Date.now();
    const run = data.running ? 'Backup running…' : due ? 'Waiting for idle' : '';
    const when = data.next === undefined ? '' : `${due ? 'Due' : 'Next backup'}: ${format.format(data.next)}`;
    text(next, [run, when].filter(Boolean).join(' · '));
    text(last, data.last === undefined ? '' : `Last success: ${format.format(data.last)}`);
    text(error, data.error ? `Last error: ${data.error}` : '');
    update();
  }

  async function sync(body?: Schedule) {
    window.clearTimeout(timer);
    request?.abort();
    const active = request = new AbortController();
    const submitted = body ? snapshot() : undefined;
    saving = Boolean(body);
    if (body) message('Saving…');
    update();
    const fallback = body ? 'Could not save backup schedule' : 'Could not load backup schedule';
    try {
      const response = await fetch(path, {
        ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.any([active.signal, AbortSignal.timeout(10_000)]),
      });
      const data: BackupStatus = await response.json();
      if (request !== active || !current()) return;
      if (!response.ok) {
        loadMessage = !body;
        message(data.error ?? fallback, true);
        return;
      }
      if (data.blocked) {
        saved = undefined;
        for (const node of [next, last, error]) text(node, '');
        message(data.blocked);
        loadMessage = true;
      } else {
        render(data, submitted);
        if (body || loadMessage) message(body ? 'Schedule saved' : '');
        loadMessage = false;
      }
    } catch {
      if (request === active && current()) {
        loadMessage = !body;
        message(fallback, true);
      }
    } finally {
      if (request === active && current()) {
        request = undefined;
        saving = false;
        update();
        if (visible()) timer = window.setTimeout(refresh, 10_000);
      }
    }
  }

  async function refresh() {
    if (visible() && !request) await sync();
  }

  form.addEventListener('input', () => {
    const draft = read();
    if (!saving && saved && same(draft, saved)) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, snapshot(draft));
    if (!saving) message('');
    update();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!save.disabled) void sync(payload());
  });
  const draft = sessionStorage.getItem(key);
  fill(draft ? JSON.parse(draft) as Draft : defaults);
  update();
  editors.set(section, { id, refresh });
  void refresh();
}
