import type { BackupSchedule as Schedule, BackupScheduleStatus as BackupStatus } from '../../../packages/protocol/backups.ts';

type Draft = Omit<Schedule, 'days'> & { days: string };

const editors = new WeakMap<HTMLElement, { id?: string; refresh: () => Promise<void> }>();
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set(['UTC', localZone, ...Intl.supportedValuesOf('timeZone')])].sort();
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
let listId = 0;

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
  const list = `backup-schedule-zones-${++listId}`;
  const title = `backup-schedule-title-${listId}`;
  const now = new Date();
  const start = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const defaults: Schedule = {
    enabled: false, mode: 'replace', frequency: 'days', days: 1, start,
    weekday: now.getDay(), time: '03:00', timezone: localZone,
  };

  section.classList.add('settings-card', 'backup-schedule');
  section.setAttribute('aria-labelledby', title);
  section.innerHTML = `
    <header><h3 id="${title}">${id === undefined ? 'Installation backup schedule' : 'Backups'}</h3>${id === undefined ? '' : '<a href="/settings/backups">View archives</a>'}</header>
    <form method="post">
      <label class="backup-schedule-toggle"><input type="checkbox" name="enabled" disabled>${id === undefined ? 'Schedule installation backups' : 'Schedule VM backups'}</label>
      <fieldset disabled>
        <label>Frequency<select name="frequency"><option value="days">Every N days</option><option value="weekly">Weekly</option></select></label>
        <label>Retention<select name="mode"><option value="replace">Replace rolling backup only</option><option value="keep">Keep all scheduled backups</option></select></label>
        <label>Days between backups<input name="days" type="number" min="1" max="365" step="1" required></label>
        <label>Start date<input name="start" type="date" min="0001-01-01" max="9999-12-31" required></label>
        <label hidden>Day of week<select name="weekday">${weekdays.map((day, index) => `<option value="${index}">${day}</option>`).join('')}</select></label>
        <label>Time<input name="time" type="time" step="60" required></label>
        <label>Time zone<input name="timezone" list="${list}" autocomplete="off" autocapitalize="off" spellcheck="false" required></label>
        <datalist id="${list}"></datalist>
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
  const timezone = get<HTMLInputElement>('[name="timezone"]');
  const zoneList = get<HTMLDataListElement>('datalist');
  const save = get<HTMLButtonElement>('button');
  const feedback = get('.save-actions .save-status');
  const next = get('[data-next]');
  const last = get('[data-last]');
  const error = get('[data-backup-error]');
  const zoneNames = new Map(zones.map(zone => [zone.toLowerCase(), zone]));
  zoneList.append(...zones.map(zone => new Option(zone, zone)));

  let saved: Schedule | undefined;
  let saving = false;
  let request: AbortController | undefined;
  let loadMessage = true;
  let timer: number | undefined;
  const current = () => editors.get(section)?.refresh === refresh;
  const visible = () => current() && section.isConnected && !section.closest('[hidden]');

  function fill(value: Draft | Schedule) {
    enabled.checked = value.enabled;
    mode.value = value.mode;
    frequency.value = value.frequency;
    days.value = String(value.days);
    date.value = value.start;
    weekday.value = String(value.weekday);
    time.value = value.time;
    timezone.value = value.timezone;
  }

  function read(): Draft {
    return {
      enabled: enabled.checked, mode: mode.value as Schedule['mode'], frequency: frequency.value as Schedule['frequency'],
      days: days.value, start: date.value, weekday: Number(weekday.value), time: time.value, timezone: timezone.value,
    };
  }

  const selectedZone = () => zoneNames.get(timezone.value.trim().toLowerCase());

  function payload(): Schedule {
    const draft = read();
    const baseline = saved!;
    if (!draft.enabled) return { ...baseline, enabled: false };
    return {
      ...draft,
      days: draft.frequency === 'days' ? Number(draft.days) : baseline.days,
      start: draft.frequency === 'days' ? draft.start : baseline.start,
      weekday: draft.frequency === 'weekly' ? draft.weekday : baseline.weekday,
      timezone: selectedZone() ?? draft.timezone,
    };
  }

  function update() {
    enabled.disabled = !saved;
    fields.disabled = !saved || !enabled.checked;
    const weekly = frequency.value === 'weekly';
    days.disabled = date.disabled = days.parentElement!.hidden = date.parentElement!.hidden = weekly;
    weekday.disabled = weekday.parentElement!.hidden = !weekly;
    timezone.setCustomValidity(timezone.value && !selectedZone() ? 'Select an IANA time zone' : '');
    save.disabled = saving || !saved || same(payload(), saved);
  }

  function message(value: string, failed = false) {
    feedback.toggleAttribute('data-error', failed);
    text(feedback, value);
  }

  function render(data: BackupStatus, submitted?: string) {
    const baseline = data.schedule ?? defaults;
    const zone = baseline.timezone.toLowerCase();
    if (!zoneNames.has(zone)) {
      zoneNames.set(zone, baseline.timezone);
      zoneList.append(new Option(baseline.timezone, baseline.timezone));
    }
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
    const submitted = body ? JSON.stringify(read()) : undefined;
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
      render(data, submitted);
      if (body || loadMessage) message(body ? 'Schedule saved' : '');
      loadMessage = false;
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
    else sessionStorage.setItem(key, JSON.stringify(draft));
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
