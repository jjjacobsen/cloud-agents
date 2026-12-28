import type { AutomationThread } from '../../../packages/protocol/index.ts';
import type { Automation, AutomationInfo, AutomationList, AutomationRequest } from '../../../packages/protocol/runs.ts';
import { enhanceSelect, refreshSelect } from './controls.ts';
import { setupCopy } from './copy.ts';
import { runFields } from './runs.ts';

const endpoint = '/api/automations';
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = [...new Set(['UTC', browserZone, ...Intl.supportedValuesOf('timeZone')])].sort();
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const localDate = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric', timeZoneName: 'short',
});
const cronPart = /^(?:\d+|(?:\*|\d+-\d+)(?:\/0*[1-9]\d*)?)$/;
const hookURL = (id: string) => `${location.origin}/hooks/${encodeURIComponent(id)}`;
type AutomationAgent = AutomationList['agents'][number];
let settingsAutomations: ReturnType<typeof mountAutomations> | undefined;
let chatAutomation: ReturnType<typeof mountChatAutomation> | undefined;

export function setupAutomations() {
  (settingsAutomations ??= mountAutomations()).load();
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

function mountEditor(form: HTMLFormElement, headingId: string, saved: (result: AutomationList) => void, cancel: () => void) {
  const cronHelp = `${headingId}-cron-format`;
  form.innerHTML = `
    <fieldset class="automation-fields">
      <h3 id="${headingId}"></h3>
      <div class="automation-grid">
        <label>Name<input name="name" required maxlength="80"></label>
        <label>Agent<select name="agent" required></select></label>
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
      <label class="choice"><input type="checkbox" name="fresh">Start each turn with fresh context</label>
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
  const agent = get<HTMLSelectElement>('[name="agent"]');
  const prompt = get<HTMLTextAreaElement>('[name="prompt"]');
  const enabled = get<HTMLInputElement>('[name="enabled"]');
  const trigger = get<HTMLSelectElement>('[name="trigger"]');
  const preset = get<HTMLSelectElement>('[name="preset"]');
  const timezone = get<HTMLSelectElement>('[name="timezone"]');
  const time = get<HTMLInputElement>('[name="time"]');
  const day = get<HTMLSelectElement>('[name="day"]');
  const cron = get<HTMLInputElement>('[name="cron"]');
  const once = get<HTMLInputElement>('[name="once"]');
  const fresh = get<HTMLInputElement>('[name="fresh"]');
  const run = get('.automation-run-fields');
  const status = get('[data-form-status]');
  const selects = [agent, trigger, preset, timezone, day];
  let editing: Automation | undefined;
  let readRun: ReturnType<typeof runFields>;

  day.replaceChildren(...days.map((label, index) => new Option(label, String(index))));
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

  function open(agents: AutomationAgent[], automation?: Automation, lockAgent = false) {
    editing = automation;
    const schedule = scheduleFields(automation?.cron);
    const zone = automation?.timezone ?? browserZone;
    const chooseAgent = new Option('Select an agent', '');
    chooseAgent.hidden = true;
    chooseAgent.disabled = true;
    agent.replaceChildren(chooseAgent, ...agents.map(({ id, name }) => new Option(name, id)));
    agent.value = automation?.agent ?? (agents.length === 1 ? agents[0].id : '');
    if (agent.selectedIndex < 0) agent.value = '';
    agent.disabled = lockAgent;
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
    fresh.checked = automation?.fresh ?? false;
    run.replaceChildren();
    readRun = runFields(run, automation?.options);
    run.querySelectorAll('select').forEach(enhanceSelect);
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
          agent: agent.value,
          prompt: prompt.value,
          enabled: enabled.checked,
          trigger: kind,
          ...(kind === 'schedule' ? { cron: cronExpression(), timezone: timezone.value } : {}),
          ...(kind === 'once' ? { at: onceInstant() } : {}),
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

  return { open, focus: () => name.focus(), saving: () => fields.disabled };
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
    show(id: string, value: string) {
      url.textContent = hookURL(id);
      secret.textContent = value;
      receipt.hidden = false;
      receipt.querySelector('h3')!.focus();
    },
  };
}

function mountChatAutomation(dialog: HTMLDialogElement) {
  const form = dialog.querySelector('form')!;
  const title = 'chat-automation-title';
  const secret = 'chat-automation-secret';
  const editor = mountEditor(form, title, result => {
    settingsAutomations?.renderList(result);
    if (!dialog.open) return;
    if (!result.id || !result.secret) return dialog.close();
    form.hidden = true;
    dialog.setAttribute('aria-labelledby', secret);
    receipt.show(result.id, result.secret);
  }, () => dialog.close());
  const receipt = mountReceipt(dialog.querySelector('.automation-receipt')!, secret, () => dialog.close());
  dialog.addEventListener('cancel', event => { if (editor.saving()) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) receipt.clear(); });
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

function mountHistory(details: HTMLDetailsElement, agent: AutomationAgent, automation: string) {
  const status = details.querySelector<HTMLElement>('.save-status')!;
  const list = details.querySelector('ul')!;
  details.hidden = false;
  let loading = false;
  details.addEventListener('toggle', async () => {
    if (!details.open || loading) return;
    loading = true;
    setStatus(status, 'Loading history…');
    try {
      const response = await fetch(`/api/threads/${encodeURIComponent(agent.id)}?automation=${encodeURIComponent(automation)}`);
      const result: { threads: AutomationThread[] } | { error: string } = await response.json();
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('Could not load history');
      list.replaceChildren(...result.threads.map(({ id, started, status }) => {
        const item = document.createElement('li');
        const link = document.createElement('a');
        link.href = `/c/${encodeURIComponent(agent.slug)}?thread=${encodeURIComponent(id)}`;
        link.textContent = `${date.format(started)} · ${status}`;
        item.append(link);
        return item;
      }));
      setStatus(status, result.threads.length ? '' : 'No automation threads');
    } catch (error) {
      setStatus(status, (error as Error).message, true);
    } finally {
      loading = false;
    }
  });
}

function mountAutomations() {
  const mount = document.querySelector<HTMLElement>('#automations')!;
  mount.setAttribute('aria-labelledby', 'automations-title');
  mount.innerHTML = `
    <header class="automations-header">
      <h2 id="automations-title">Automations</h2>
      <button type="button" data-new hidden>New automation</button>
    </header>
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
          <summary>Thread history on this agent</summary>
          <p class="save-status" role="status"></p>
          <ul></ul>
        </details>
      </li>
    </template>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => mount.querySelector<T>(selector)!;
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
  let loaded = false;
  let hasWebhooks = false;
  let opener: HTMLButtonElement;
  const editor = mountEditor(form, 'automation-editor-title', result => {
    form.hidden = true;
    finish(result, 'Automation saved', true);
  }, () => {
    form.hidden = true;
    updateView();
    (opener.isConnected ? opener : newButton).focus();
  });
  const receipt = mountReceipt(get('.automation-receipt'), 'automation-secret-title', () => {
    receipt.clear();
    if (form.hidden) newButton.focus();
    else editor.focus();
  });

  function updateView() {
    newButton.hidden = !form.hidden || !loaded || !agents.length;
    list.hidden = !form.hidden || !loaded || !list.children.length;
    empty.hidden = !form.hidden || !loaded || Boolean(list.children.length);
    empty.textContent = agents.length ? 'No automations yet' : 'Pair an agent to create an automation';
    help.hidden = !form.hidden || !loaded || !hasWebhooks;
  }

  function openEditor(button: HTMLButtonElement, automation?: Automation) {
    opener = button;
    editor.open(agents, automation);
    setStatus(status);
    updateView();
    editor.focus();
  }

  function row(info: AutomationInfo) {
    const { pending, triggered, last, error, ...automation } = info;
    const { id, name, enabled, trigger } = automation;
    const assignedAgent = agents.find(agent => agent.id === automation.agent);
    const fragment = template.content.cloneNode(true) as DocumentFragment;
    fragment.querySelector('h3')!.textContent = name;
    fragment.querySelector('.save-status')!.textContent = [
      assignedAgent?.name ?? 'Agent unavailable',
      enabled ? 'Enabled' : 'Disabled',
      trigger === 'webhook' ? 'Webhook' : trigger === 'once' ? `Once: ${localDate.format(automation.at!)}` : scheduleLabel(automation),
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

    action('[data-edit]', button => openEditor(button, automation));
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
    if (assignedAgent) mountHistory(fragment.querySelector('.automation-history')!, assignedAgent, id);
    return fragment;
  }

  function renderList(result: AutomationList) {
    agents = result.agents;
    hasWebhooks = result.automations.some(automation => automation.trigger === 'webhook');
    list.replaceChildren(...result.automations.map(row));
    loaded = true;
    retry.hidden = true;
    updateView();
  }

  function finish(result: AutomationList, success: string, fromEditor = false) {
    renderList(result);
    setStatus(status, success);
    if (mount.closest('[hidden]')) return;
    if (result.id && result.secret) receipt.show(result.id, result.secret);
    else if (fromEditor) newButton.focus();
  }

  async function request(body?: AutomationRequest, success = '') {
    if (controls.disabled) return;
    controls.disabled = newButton.disabled = true;
    retry.hidden = true;
    setStatus(status, body ? 'Updating automation…' : 'Loading automations…');
    try {
      finish(await automationRequest(body), success);
    } catch (error) {
      setStatus(status, (error as Error).message, true);
      if (!body) {
        loaded = false;
        retry.hidden = false;
        updateView();
      }
    } finally {
      controls.disabled = newButton.disabled = false;
    }
  }

  newButton.addEventListener('click', () => openEditor(newButton));
  retry.addEventListener('click', () => void request());
  return {
    renderList,
    load() {
      receipt.clear();
      if (form.hidden) void request();
    },
  };
}
