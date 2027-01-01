import type { AutomationThread } from '../../../packages/protocol/index.ts';
import type { Automation, AutomationInfo, AutomationList, AutomationNotification, AutomationRequest } from '../../../packages/protocol/runs.ts';
import { enhanceSelect, refreshSelect } from './controls.ts';
import { setupCopy } from './copy.ts';
import { runFields } from './runs.ts';

const endpoint = '/api/automations';
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set(['UTC', browserZone, ...Intl.supportedValuesOf('timeZone')])].sort();
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const notificationLabels: Record<AutomationNotification, string> = { off: 'Off', agent: 'When the agent decides', always: 'Every run' };
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const localDate = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', timeZoneName: 'short',
});
const cronPart = /^(?:\d+|(?:\*|\d+-\d+)(?:\/0*[1-9]\d*)?)$/;
const hookURL = (id: string) => `${location.origin}/hooks/${encodeURIComponent(id)}`;
type AutomationAgent = AutomationList['agents'][number];
let settingsAutomations: ReturnType<typeof mountAutomations> | undefined;
const agentAutomations = new WeakMap<HTMLElement, ReturnType<typeof mountAutomations>>();
let currentAgentAutomations: ReturnType<typeof mountAutomations> | undefined;
let chatAutomation: ReturnType<typeof mountChatAutomation> | undefined;
let memberAgents: Set<string> | undefined;

export function setupAutomations(admin: boolean) {
  (settingsAutomations ??= mountAutomations(document.querySelector<HTMLElement>('#automations')!, admin)).load();
}

export function setupAgentAutomations(panel: HTMLElement, agent: string, heading: HTMLElement) {
  let automations = agentAutomations.get(panel);
  if (!automations) {
    automations = mountAutomations(panel, true, { agent, heading });
    agentAutomations.set(panel, automations);
  }
  currentAgentAutomations = automations;
  automations.load();
}

function syncAutomationLists(result: AutomationList, source?: (result: AutomationList) => void) {
  for (const view of [settingsAutomations, currentAgentAutomations]) {
    if (view && view.renderList !== source) view.renderList(result);
  }
}

export function syncAutomationAccess(agents: AutomationAgent[]) {
  memberAgents = new Set(agents.map(({ id }) => id));
  settingsAutomations?.refreshAccess();
}

export function resetAutomations() {
  settingsAutomations?.reset();
  settingsAutomations = currentAgentAutomations = undefined;
  memberAgents = undefined;
}

export function openAutomation(dialog: HTMLDialogElement, agent: AutomationAgent, opener: HTMLButtonElement) {
  (chatAutomation ??= mountChatAutomation(dialog))(agent, opener);
}

function scheduleFields(cron?: string) {
  const match = cron?.match(/^([0-5]?\d) ([01]?\d|2[0-3]) \* \* (\*|1-5|[0-7])$/);
  if (!match) return { preset: cron ? 'custom' : 'daily', time: '09:00', day: '1' };
  const [, minute, hour, days] = match;
  return {
    preset: days === '*' ? 'daily' : days === '1-5' ? 'weekdays' : 'weekly',
    time: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`,
    day: /^[0-6]$/.test(days) ? days : days === '7' ? '0' : '1',
  };
}

function scheduleLabel(automation: Automation) {
  const { preset, time, day } = scheduleFields(automation.cron);
  const schedule = preset === 'custom' ? automation.cron
    : `${preset === 'daily' ? 'Daily' : preset === 'weekdays' ? 'Weekdays' : `Every ${days[Number(day)]}`} at ${time}`;
  return `${schedule} (${automation.timezone})`;
}

function localDateTime(at: number) {
  const value = new Date(at);
  const year = String(value.getFullYear()).padStart(4, '0');
  const [month, day, hour, minute] = [value.getMonth() + 1, value.getDate(), value.getHours(), value.getMinutes()]
    .map(part => String(part).padStart(2, '0'));
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

function setStatus(element: HTMLElement, message = '', error = false) {
  element.toggleAttribute('data-error', error);
  element.textContent = message;
}

async function automationRequest(body?: AutomationRequest) {
  const response = await fetch(endpoint, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result: AutomationList | { error: string } = await response.json();
  if ('error' in result) throw new Error(result.error);
  if (!response.ok) throw new Error(body ? 'Could not update automation' : 'Could not load automations');
  return result;
}

function mountEditor(form: HTMLFormElement, headingId: string, saved: (result: AutomationList) => void, cancel: () => void, fixedAgent?: string) {
  const cronHelp = `${headingId}-cron-format`;
  form.innerHTML = `
    <fieldset class="automation-fields">
      <h3 id="${headingId}"></h3>
      <div class="automation-grid">
        <label>Name<input name="name" required maxlength="80"></label>
        ${fixedAgent ? '' : '<label>Agent<select name="agent" required data-select-search></select></label>'}
      </div>
      <label>Prompt<textarea name="prompt" required maxlength="16000" rows="6"></textarea></label>
      <div class="automation-grid">
        <label>Trigger<select name="trigger"><option value="schedule">Schedule</option><option value="once">Once</option><option value="webhook">Webhook</option></select></label>
        <label class="choice"><input type="checkbox" name="enabled" checked>Enabled</label>
      </div>
      <div class="automation-grid" data-schedule>
        <label>Repeat<select name="preset"><option value="daily">Daily</option><option value="weekdays">Weekdays</option><option value="weekly">Weekly</option><option value="custom">Custom cron</option></select></label>
        <label>Time zone<select name="timezone" data-select-search></select></label>
        <label>Time<input type="time" name="time"></label>
        <div data-weekly><label>Day<select name="day"></select></label></div>
        <label data-cron>Cron expression<input name="cron" maxlength="256" placeholder="0 9 * * 1-5" aria-describedby="${cronHelp}" spellcheck="false" autocapitalize="none"></label>
        <p class="save-status automation-cron-format" id="${cronHelp}">Minute, hour, day of month, month, day of week (0 = Sunday)</p>
      </div>
      <label data-once>Date and time (${browserZone})<input type="datetime-local" name="once"></label>
      <p class="save-status" data-hook-note>Save to get the webhook URL and secret</p>
      <label>Notifications<select name="notification"></select></label>
      <label class="choice"><input type="checkbox" name="fresh">Create thread with fresh context</label>
      <div class="automation-run-fields"></div>
      <p class="save-status" data-form-status role="status"></p>
      <div class="save-actions">
        <button type="submit">Save automation</button>
        <button type="button" class="secondary" data-cancel>Cancel</button>
      </div>
    </fieldset>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => form.querySelector<T>(selector)!;
  const fields = get<HTMLFieldSetElement>('fieldset');
  const name = get<HTMLInputElement>('[name="name"]');
  const agent = form.querySelector<HTMLSelectElement>('[name="agent"]');
  const prompt = get<HTMLTextAreaElement>('[name="prompt"]');
  const enabled = get<HTMLInputElement>('[name="enabled"]');
  const trigger = get<HTMLSelectElement>('[name="trigger"]');
  const preset = get<HTMLSelectElement>('[name="preset"]');
  const timezone = get<HTMLSelectElement>('[name="timezone"]');
  const time = get<HTMLInputElement>('[name="time"]');
  const day = get<HTMLSelectElement>('[name="day"]');
  const cron = get<HTMLInputElement>('[name="cron"]');
  const once = get<HTMLInputElement>('[name="once"]');
  const notification = get<HTMLSelectElement>('[name="notification"]');
  const fresh = get<HTMLInputElement>('[name="fresh"]');
  const run = get('.automation-run-fields');
  const status = get('[data-form-status]');
  const selects = [...form.querySelectorAll('select')];
  let editing: Automation | undefined;
  let readRun: ReturnType<typeof runFields>;

  day.replaceChildren(...days.map((label, index) => new Option(label, String(index))));
  notification.replaceChildren(...Object.entries(notificationLabels).map(([value, label]) => new Option(label, value)));
  for (const select of selects) enhanceSelect(select);

  function updateTrigger() {
    const scheduled = trigger.value === 'schedule';
    const custom = scheduled && preset.value === 'custom';
    get('[data-schedule]').hidden = !scheduled;
    time.closest('label')!.hidden = !(time.required = scheduled && !custom);
    get('[data-weekly]').hidden = !scheduled || preset.value !== 'weekly';
    get('[data-cron]').hidden = get('.automation-cron-format').hidden = !(cron.required = custom);
    get('[data-once]').hidden = !(once.required = trigger.value === 'once');
    get('[data-hook-note]').hidden = trigger.value !== 'webhook' || editing?.trigger === 'webhook';
  }

  function cronExpression() {
    if (preset.value === 'custom') {
      const fields = cron.value.trim().split(/\s+/);
      if (fields.length !== 5 || !fields.every(field => field.split(',').every(part => cronPart.test(part)))) {
        throw new Error('Enter a five-field numeric cron expression');
      }
      return fields.join(' ');
    }
    const [hour, minute] = time.value.split(':').map(Number);
    return `${minute} ${hour} * * ${preset.value === 'daily' ? '*' : preset.value === 'weekdays' ? '1-5' : day.value}`;
  }

  function onceInstant() {
    if (editing?.at !== undefined && once.value === localDateTime(editing.at)) return editing.at;
    const at = new Date(once.value).getTime();
    if (!Number.isFinite(at) || localDateTime(at) !== once.value) throw new Error('Choose a valid local date and time');
    return at;
  }

  function setAgents(agents: AutomationAgent[], selected = agent?.value) {
    if (!agent) return;
    if (agent.options.length !== agents.length + 1 || agents.some(({ id, name }, index) =>
      agent.options[index + 1].value !== id || agent.options[index + 1].text !== name)) {
      const placeholder = new Option('Select an agent', '');
      placeholder.hidden = placeholder.disabled = true;
      agent.replaceChildren(placeholder, ...agents.map(({ id, name }) => new Option(name, id)));
    }
    agent.value = selected ?? '';
    if (agent.selectedIndex < 0) agent.value = '';
    refreshSelect(agent);
  }

  function open(agents: AutomationAgent[], automation?: Automation, lockAgent = false) {
    editing = automation;
    const schedule = scheduleFields(automation?.cron);
    const zone = automation?.timezone ?? browserZone;
    if (agent) agent.disabled = lockAgent;
    setAgents(agents, automation?.agent ?? (agents.length === 1 ? agents[0].id : ''));
    timezone.replaceChildren(...(zones.includes(zone) ? zones : [zone, ...zones]).map(value => new Option(value, value)));
    timezone.value = zone;
    name.value = automation?.name ?? '';
    prompt.value = automation?.prompt ?? '';
    trigger.value = automation?.trigger ?? 'schedule';
    enabled.checked = automation?.enabled ?? true;
    preset.value = schedule.preset;
    time.value = schedule.time;
    day.value = schedule.day;
    cron.value = automation?.cron ?? '';
    once.value = automation?.at === undefined ? '' : localDateTime(automation.at);
    notification.value = automation?.notification ?? 'off';
    fresh.checked = automation?.fresh ?? false;
    run.replaceChildren();
    readRun = runFields(run, automation?.options);
    get('h3').textContent = automation ? 'Edit automation' : 'New automation';
    setStatus(status);
    form.hidden = false;
    updateTrigger();
    for (const select of selects) refreshSelect(select);
  }

  trigger.addEventListener('change', updateTrigger);
  preset.addEventListener('change', updateTrigger);
  get('[data-cancel]').addEventListener('click', cancel);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (fields.disabled) return;
    try {
      if (!name.value.trim() || !prompt.value.trim()) throw new Error('Enter a name and prompt');
      const kind = trigger.value as Automation['trigger'];
      const body: AutomationRequest = {
        action: 'save',
        automation: {
          id: editing?.id,
          name: name.value.trim(),
          agent: fixedAgent ?? agent!.value,
          prompt: prompt.value,
          enabled: enabled.checked,
          trigger: kind,
          ...(kind === 'schedule' ? { cron: cronExpression(), timezone: timezone.value } : {}),
          ...(kind === 'once' ? { at: onceInstant() } : {}),
          notification: notification.value as AutomationNotification,
          fresh: fresh.checked,
          options: readRun(),
        },
      };
      fields.disabled = true;
      setStatus(status, 'Updating automation…');
      saved(await automationRequest(body));
    } catch (error) {
      setStatus(status, (error as Error).message, true);
    } finally {
      fields.disabled = false;
    }
  });

  return {
    open, setAgents,
    sourceAgent: () => editing?.agent,
    focus: () => name.focus(),
    saving: () => fields.disabled,
    clear() {
      form.hidden = true;
      form.querySelectorAll<HTMLElement>('.select-popup:popover-open').forEach(popup => popup.hidePopover());
      form.reset();
      setAgents([]);
      run.replaceChildren();
      for (const select of selects) refreshSelect(select);
      editing = undefined;
      setStatus(status);
    },
  };
}

function mountReceipt(receipt: HTMLElement, headingId: string, dismiss: () => void) {
  receipt.setAttribute('aria-labelledby', headingId);
  receipt.innerHTML = `
    <h3 id="${headingId}" tabindex="-1">Webhook secret</h3>
    <p>Copy the secret now. It is shown only once</p>
    <div class="key-value"><code aria-label="Webhook URL" data-url></code><button type="button" class="secondary">Copy URL</button></div>
    <div class="key-value"><code aria-label="Webhook secret" data-secret></code><button type="button" class="secondary">Copy secret</button></div>
    <button type="button" class="secondary">Done</button>`;
  const url = receipt.querySelector('[data-url]')!;
  const secret = receipt.querySelector('[data-secret]')!;
  const [copyURL, copySecret, done] = receipt.querySelectorAll('button');
  setupCopy(copyURL, () => url.textContent);
  setupCopy(copySecret, () => secret.textContent);
  done.addEventListener('click', dismiss);
  return {
    clear() {
      receipt.hidden = true;
      url.textContent = secret.textContent = '';
    },
    show(id: string, value: string, focus = true) {
      url.textContent = hookURL(id);
      secret.textContent = value;
      receipt.hidden = false;
      if (focus) receipt.querySelector('h3')!.focus();
    },
  };
}

function mountChatAutomation(dialog: HTMLDialogElement) {
  const form = dialog.querySelector('form')!;
  const title = 'chat-automation-title';
  const secret = 'chat-automation-secret';
  const editor = mountEditor(form, title, result => {
    if (!dialog.open) return;
    syncAutomationLists(result);
    if (!result.id || !result.secret) return dialog.close();
    form.hidden = true;
    dialog.setAttribute('aria-labelledby', secret);
    receipt.show(result.id, result.secret);
  }, () => dialog.close());
  const receipt = mountReceipt(dialog.querySelector('.automation-receipt')!, secret, () => dialog.close());
  dialog.addEventListener('cancel', event => { if (editor.saving()) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    receipt.clear();
    editor.clear();
  });
  return (agent: AutomationAgent, opener: HTMLButtonElement) => {
    if (dialog.open || editor.saving()) return;
    receipt.clear();
    editor.open([agent], undefined, true);
    dialog.setAttribute('aria-labelledby', title);
    dialog.scrollTop = 0;
    opener.focus({ preventScroll: true });
    dialog.showModal();
    editor.focus();
  };
}

const manualHistory = new WeakMap<HTMLElement, (slug: string) => void>();

export function setupManualThreads(panel: HTMLElement, agent: AutomationAgent) {
  if (!manualHistory.has(panel)) manualHistory.set(panel, mountHistory(panel, agent));
  manualHistory.get(panel)!(agent.slug);
}

function mountHistory(details: HTMLElement, agent: AutomationAgent, automation?: string) {
  const summary = details.querySelector('summary');
  const status = details.querySelector<HTMLElement>('.save-status')!;
  const list = details.querySelector('ul')!;
  const links = new Map<string, HTMLAnchorElement>();
  let slug = agent.slug;
  let ready = false;
  let loading = false;
  details.hidden = false;

  const threadPath = (id: string) => `/c/${encodeURIComponent(slug)}?thread=${encodeURIComponent(id)}`;

  async function load() {
    if (loading) return;
    loading = true;
    try {
      const query = automation ? '?automation=' + encodeURIComponent(automation) : '';
      const response = await fetch(`/api/threads/${encodeURIComponent(agent.id)}${query}`);
      const result: { threads: AutomationThread[] } | { error: string } = await response.json();
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('Could not load history');
      const ids = new Set(result.threads.map(({ id }) => id));
      for (const [id, link] of links) {
        if (ids.has(id)) continue;
        link.parentElement!.remove();
        links.delete(id);
      }
      result.threads.forEach(({ id, name, started, status }, index) => {
        let link = links.get(id);
        if (!link) {
          const item = document.createElement('li');
          item.innerHTML = '<a><time></time> <span></span></a>';
          link = item.querySelector('a')!;
          if (!automation) {
            const title = document.createElement('strong');
            title.textContent = name;
            link.prepend(title);
          }
          link.href = threadPath(id);
          links.set(id, link);
        }
        const time = link.querySelector('time')!;
        const instant = new Date(started).toISOString();
        if (time.dateTime !== instant) {
          time.dateTime = instant;
          time.textContent = date.format(started);
        }
        const state = link.querySelector('span')!;
        if (state.textContent !== status) state.textContent = status;
        const item = link.parentElement!;
        if (list.children[index] !== item) list.insertBefore(item, list.children[index] ?? null);
      });
      setStatus(status, result.threads.length ? '' : automation ? 'No automation threads' : 'No manual threads');
    } catch (error) {
      setStatus(status, (error as Error).message, true);
    } finally {
      ready = true;
      loading = false;
    }
  }

  summary?.addEventListener('click', async event => {
    if (details.hasAttribute('open')) return;
    if (ready) {
      void load();
      return;
    }
    // Open with the first result so the card expands only once.
    event.preventDefault();
    if (loading) return;
    summary.setAttribute('aria-busy', 'true');
    await load();
    summary.removeAttribute('aria-busy');
    details.setAttribute('open', '');
  });

  return (nextSlug: string) => {
    if (slug !== nextSlug) {
      slug = nextSlug;
      for (const [id, link] of links) link.href = threadPath(id);
    }
    if (!summary || details.hasAttribute('open')) void load();
  };
}

function mountAutomations(mount: HTMLElement, admin: boolean, scope?: { agent: string; heading: HTMLElement }) {
  const prefix = scope ? `agent-${scope.agent}-automation` : 'automation';
  const createButton = '<button type="button" data-new hidden>New automation</button>';
  if (!scope) mount.setAttribute('aria-labelledby', 'automations-title');
  mount.innerHTML = `
    ${scope ? createButton : `<header class="automations-header">
      <h2 id="automations-title" tabindex="-1">Automations</h2>
      ${createButton}
    </header>`}
    <p class="save-status" data-status role="status"></p>
    <button class="secondary automation-retry" type="button" hidden>Reload automations</button>
    <section class="settings-card automation-receipt" hidden></section>
    <p class="save-status" data-empty hidden></p>
    <form class="settings-card automation-editor" method="post" hidden></form>
    <fieldset class="automation-controls">
      <ul class="settings-list automation-list" aria-label="Automations" hidden></ul>
      <details class="settings-card automation-help" hidden>
        <summary>Webhook setup</summary>
        <p>Send a JSON POST with <code>Content-Type: application/json</code>, <code>Authorization: Bearer SECRET</code>, and an <code>Idempotency-Key</code>. Use the same key on retries</p>
        <p>For GitHub, use the webhook URL, select <code>application/json</code>, and enter the secret in <strong>Secret</strong>. GitHub sends <code>X-Hub-Signature-256</code> and <code>X-GitHub-Delivery</code></p>
      </details>
    </fieldset>
    <template>
      <li class="settings-card automation-card">
        <div class="automation-row">
          <div><h3></h3><p class="save-status"></p><p class="error"></p></div>
          <div class="automation-actions">
            <button type="button" class="secondary" data-edit>Edit</button>
            <button type="button" class="secondary" data-toggle></button>
            <button type="button" class="secondary" data-run>Run now</button>
            <button type="button" class="secondary automation-delete" data-delete>Delete</button>
          </div>
        </div>
        <div class="automation-hook" hidden>
          <div class="key-value"><code></code><button type="button" class="secondary" data-copy-url>Copy URL</button></div>
          <button type="button" class="secondary" data-rotate>Rotate secret</button>
        </div>
        <details class="automation-history" hidden>
          <summary>Thread history</summary>
          <ul></ul>
          <p class="save-status" role="status"></p>
        </details>
      </li>
    </template>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => mount.querySelector<T>(selector)!;
  const heading = scope?.heading ?? get('h2');
  const newButton = get<HTMLButtonElement>('[data-new]');
  const status = get('[data-status]');
  const retry = get<HTMLButtonElement>('.automation-retry');
  const empty = get('[data-empty]');
  const controls = get<HTMLFieldSetElement>('.automation-controls');
  const form = get<HTMLFormElement>('form');
  const list = get<HTMLUListElement>('.automation-list');
  const help = get<HTMLDetailsElement>('.automation-help');
  const template = get<HTMLTemplateElement>('template');
  let agents: AutomationAgent[] = [];
  let automations: AutomationInfo[] = [];
  type Row = { element: HTMLLIElement; key: string; agent?: string; refreshHistory?: ReturnType<typeof mountHistory> };
  const rows = new Map<string, Row>();
  let loaded = false;
  let loadVersion = 0;
  let receiptId: string | undefined;
  let opener: HTMLButtonElement;
  const editor = mountEditor(form, `${prefix}-editor-title`, result => {
    const wasOpen = !form.hidden;
    editor.clear();
    if (wasOpen) finish(result, 'Automation saved', true);
    else renderList(result);
  }, () => {
    editor.clear();
    updateView();
    (opener.isConnected ? opener : newButton).focus({ preventScroll: true });
  }, scope?.agent);
  const receipt = mountReceipt(get('.automation-receipt'), `${prefix}-secret-title`, () => {
    clearReceipt();
    if (form.hidden) newButton.focus();
    else editor.focus();
  });

  function clearReceipt() {
    receipt.clear();
    receiptId = undefined;
  }

  function updateView() {
    newButton.hidden = !form.hidden || !loaded || !agents.length;
    list.hidden = !form.hidden || !loaded || !list.children.length;
    empty.hidden = !form.hidden || !loaded || Boolean(list.children.length);
    empty.textContent = agents.length ? 'No automations yet' : scope ? 'Agent unavailable'
      : admin ? 'Pair an agent to create an automation' : 'No agents available';
    help.hidden = !form.hidden || !loaded || !automations.some(automation => automation.trigger === 'webhook');
  }

  function openEditor(button: HTMLButtonElement, automation?: Automation) {
    if (editor.saving()) return;
    opener = button;
    editor.open(agents, automation);
    setStatus(status);
    updateView();
    editor.focus();
  }

  function row(info: AutomationInfo, assignedAgent: AutomationAgent | undefined, key: string, previous?: Row): Row {
    const { pending, triggered, last, error, ...automation } = info;
    const { id, name, enabled, trigger } = automation;
    const fragment = template.content.cloneNode(true) as DocumentFragment;
    fragment.querySelector('h3')!.textContent = name;
    fragment.querySelector('.save-status')!.textContent = [
      scope ? '' : assignedAgent?.name ?? 'Agent unavailable',
      enabled ? 'Enabled' : 'Disabled',
      trigger === 'webhook' ? 'Webhook' : trigger === 'once' ? `Once: ${localDate.format(automation.at!)}` : scheduleLabel(automation),
      `Notifications: ${notificationLabels[automation.notification ?? 'off']}`,
      triggered && !pending ? 'Triggered' : '',
      pending ? `${pending} queued` : '',
      last === undefined ? '' : `Last turn: ${date.format(last)}`,
    ].filter(Boolean).join(' · ');
    fragment.querySelector('.error')!.textContent = error ?? '';

    function action(selector: string, onClick: (button: HTMLButtonElement) => void, label?: string) {
      const button = fragment.querySelector<HTMLButtonElement>(selector)!;
      if (label) button.textContent = label;
      button.setAttribute('aria-label', `${button.textContent}: ${name}`);
      button.addEventListener('click', () => onClick(button));
      return button;
    }

    action('[data-edit]', button => openEditor(button, automation)).disabled = Boolean(scope && !assignedAgent);
    action('[data-toggle]', () => {
      void request({ action: 'save', automation: { ...automation, enabled: !enabled } }, enabled ? 'Automation disabled' : 'Automation enabled');
    }, enabled ? 'Disable' : 'Enable').disabled = !assignedAgent;
    action('[data-run]', () => void request({ action: 'run', id }, 'Turn queued'), trigger === 'once' ? 'Run once now' : 'Run now')
      .disabled = !enabled || !assignedAgent || Boolean(triggered);
    action('[data-delete]', () => {
      if (confirm(`Delete the automation “${name}”?`)) void request({ action: 'delete', id }, 'Automation deleted');
    });
    if (trigger === 'webhook') {
      fragment.querySelector<HTMLElement>('.automation-hook')!.hidden = false;
      const url = hookURL(id);
      fragment.querySelector('code')!.textContent = url;
      const copy = fragment.querySelector<HTMLButtonElement>('[data-copy-url]')!;
      copy.setAttribute('aria-label', `Copy webhook URL: ${name}`);
      setupCopy(copy, () => url);
      action('[data-rotate]', () => {
        if (confirm(`Rotate the webhook secret for “${name}”? The old secret will stop working`)) {
          void request({ action: 'rotate', id }, 'Webhook secret rotated');
        }
      });
    }
    const element = fragment.firstElementChild as HTMLLIElement;
    if (previous && previous.agent === assignedAgent?.id) {
      const [actions, hook] = previous.element.children;
      const [nextActions, nextHook] = element.children;
      actions.replaceWith(nextActions);
      hook.replaceWith(nextHook);
      if (assignedAgent) previous.refreshHistory!(assignedAgent.slug);
      return { ...previous, key };
    }
    return {
      element,
      key,
      agent: assignedAgent?.id,
      refreshHistory: assignedAgent && mountHistory(element.querySelector('.automation-history')!, assignedAgent, id),
    };
  }

  function renderRows() {
    const active = document.activeElement as HTMLElement;
    const focused = list.contains(active) ? active : undefined;
    const ids = new Set(automations.map(({ id }) => id));
    for (const [id, { element }] of rows) {
      if (ids.has(id)) continue;
      element.remove();
      rows.delete(id);
    }
    if (receiptId && !ids.has(receiptId)) clearReceipt();
    automations.forEach((info, index) => {
      const assigned = agents.find(({ id }) => id === info.agent);
      const key = JSON.stringify([info, assigned]);
      const previous = rows.get(info.id);
      const current = previous?.key === key ? previous : row(info, assigned, key, previous);
      const { element } = current;
      if (previous && element !== previous.element) previous.element.remove();
      rows.set(info.id, current);
      if (list.children[index] !== element) list.insertBefore(element, list.children[index] ?? null);
    });
    updateView();
    if (focused && focused !== document.activeElement) {
      (focused.isConnected ? focused : newButton.hidden ? heading : newButton).focus({ preventScroll: true });
    }
  }

  function applyAccess() {
    const access = memberAgents;
    if (access) {
      agents = agents.filter(({ id }) => access.has(id));
      automations = automations.filter(({ agent }) => access.has(agent));
    }
    const source = editor.sourceAgent();
    const revoked = source && access && !access.has(source);
    const focused = revoked && form.contains(document.activeElement);
    if (revoked) editor.clear();
    else if (!form.hidden) editor.setAgents(agents);
    renderRows();
    if (focused) (newButton.hidden ? heading : newButton).focus({ preventScroll: true });
  }

  function renderList(result: AutomationList) {
    if (!list.isConnected) return;
    ++loadVersion;
    agents = scope ? result.agents.filter(({ id }) => id === scope.agent) : result.agents;
    automations = scope ? result.automations.filter(({ agent }) => agent === scope.agent) : result.automations;
    loaded = true;
    retry.hidden = true;
    applyAccess();
  }

  function finish(result: AutomationList, success: string, fromEditor = false) {
    if (!list.isConnected) return;
    renderList(result);
    syncAutomationLists(result, renderList);
    setStatus(status, success);
    const visible = !mount.closest('[hidden]');
    if (result.id && result.secret && rows.has(result.id) && (visible || scope)) {
      receiptId = result.id;
      receipt.show(result.id, result.secret, visible);
    } else if (fromEditor && visible) newButton.focus({ preventScroll: true });
  }

  async function request(body: AutomationRequest, success: string) {
    if (controls.disabled) return;
    controls.disabled = newButton.disabled = true;
    retry.hidden = true;
    setStatus(status, 'Updating automation…');
    try {
      finish(await automationRequest(body), success);
    } catch (error) {
      setStatus(status, (error as Error).message, true);
    } finally {
      controls.disabled = newButton.disabled = false;
    }
  }

  async function load() {
    const version = ++loadVersion;
    if (!loaded) setStatus(status, 'Loading automations…');
    try {
      const result = await automationRequest();
      if (version !== loadVersion || !list.isConnected) return;
      renderList(result);
      if (!controls.disabled) setStatus(status);
    } catch (error) {
      if (version !== loadVersion || !list.isConnected) return;
      setStatus(status, (error as Error).message, true);
      retry.hidden = false;
    }
  }

  newButton.addEventListener('click', () => openEditor(newButton));
  retry.addEventListener('click', () => void load());
  return {
    renderList,
    refreshAccess() {
      applyAccess();
      if (!mount.hidden) void load();
    },
    load() {
      if (!scope) clearReceipt();
      if (scope || !admin || form.hidden) void load();
    },
    reset: () => mount.replaceChildren(),
  };
}
