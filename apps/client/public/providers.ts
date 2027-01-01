import { enhanceSelect, refreshSelect } from './controls.ts';
import type { BrokerAction, BrokerProvider, BrokerResult, Connection, ConnectionUsage, Grant, Limits, Meter } from '../../../packages/protocol/broker.ts';
import type { ProviderEvent } from '../../../packages/protocol/index.ts';

const names: Record<BrokerProvider, string> = {
  openrouter: 'OpenRouter',
  'vercel-ai-gateway': 'Vercel AI Gateway',
  'openai-codex': 'OpenAI Codex',
  'opencode-go': 'OpenCode Go',
  typesafe: 'TypeSafe',
  exa: 'Exa',
};
const windows = { primary: 'Primary', secondary: 'Secondary', rolling: 'Rolling (5h)', weekly: 'Weekly', monthly: 'Monthly' };
const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const resetDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

type Agent = { id: string; name: string };
type Result = BrokerResult & { agents: Agent[] };
type Reply = Extract<BrokerAction, { action: 'reply' }>;
type Login = Extract<BrokerAction, { action: 'login' }>;
type Mount = { refresh: () => Promise<void>; clear: () => void };
let providers: Mount | undefined;
let usage: Mount | undefined;
let nextId = 0;

export function setupProviders() {
  return (providers ??= mountProviders(document.querySelector<HTMLElement>('#providers')!)).refresh();
}

export function setupProviderUsage() {
  return (usage ??= mountUsage(document.querySelector<HTMLElement>('#provider-usage')!)).refresh();
}

export function clearProviders() {
  providers?.clear();
  usage?.clear();
  providers = usage = undefined;
}

async function request(action: BrokerAction, lifetime?: AbortSignal): Promise<Result> {
  const timeout = AbortSignal.timeout(action.action === 'usage' ? 30_000 : 20_000);
  const response = await fetch('/api/providers', {
    method: 'POST', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    signal: lifetime ? AbortSignal.any([lifetime, timeout]) : timeout,
    body: JSON.stringify(action),
  });
  const data: Result = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || 'Provider request failed');
  return data;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(text: string, action?: () => void) {
  const node = element('button', action ? 'secondary' : '', text);
  node.type = action ? 'button' : 'submit';
  if (action) node.addEventListener('click', () => {
    if (node.ariaDisabled !== 'true') action();
  });
  return node;
}

function status() {
  const node = element('p', 'save-status broker-status');
  node.setAttribute('role', 'status');
  return node;
}

function report(node: HTMLElement, text: string, error = false) {
  node.textContent = text;
  node.toggleAttribute('data-error', error);
}

function field(title: string, control: HTMLElement) {
  const label = element('label', '', title);
  label.append(control);
  return label;
}

function input(type: string, required = false) {
  const node = element('input');
  node.type = type;
  node.required = required;
  node.autocomplete = 'off';
  node.autocapitalize = 'off';
  node.spellcheck = false;
  return node;
}

function select<T extends string>(options: [T, string][]) {
  const node = element('select');
  node.append(...options.map(([value, label]) => new Option(label, value)));
  return node;
}

function disclosure(label: string) {
  const node = element('details', 'broker-disclosure');
  const summary = element('summary', '', label);
  node.append(summary);
  return { node, summary };
}

function wrapError(error: unknown, message: string) {
  return error instanceof Error && error.message ? `${message}: ${error.message}` : message;
}

function hasCostLimits(connection: Connection) {
  return connection.provider === 'openrouter' || connection.provider === 'vercel-ai-gateway' || connection.provider === 'exa' && connection.billing;
}

function limitEditor(provider: BrokerProvider, perAgent = false) {
  const node = element('div', 'broker-fields');
  const daily = input('number');
  const monthly = input('number');
  const choices = provider === 'openai-codex' ? (['primary', 'secondary'] as const) : (['rolling', 'weekly', 'monthly'] as const);
  const quota = !perAgent && (provider === 'openai-codex' || provider === 'opencode-go');
  daily.min = monthly.min = '0';
  daily.step = monthly.step = 'any';
  daily.placeholder = monthly.placeholder = 'No limit';
  let windowSelect: HTMLSelectElement | undefined;
  if (quota) {
    windowSelect = select(choices.map(key => [key, windows[key]]));
    node.append(field('Subscription window', windowSelect));
    enhanceSelect(windowSelect);
  }
  const unit = quota ? 'percentage points' : 'USD';
  node.append(field(`Daily limit (${unit})`, daily), field(`Monthly limit (${unit})`, monthly));
  return {
    node,
    update(limits: Limits) {
      daily.value = limits.daily?.toString() ?? '';
      monthly.value = limits.monthly?.toString() ?? '';
      if (windowSelect) {
        windowSelect.value = limits.window ?? choices[0];
        refreshSelect(windowSelect);
      }
    },
    show(visible: boolean) {
      node.hidden = daily.disabled = monthly.disabled = !visible;
    },
    value(): Limits {
      if (node.hidden) return {};
      const limits: Limits = {};
      if (daily.value) limits.daily = daily.valueAsNumber;
      if (monthly.value) limits.monthly = monthly.valueAsNumber;
      if (windowSelect && (daily.value || monthly.value)) limits.window = windowSelect.value as Limits['window'];
      return limits;
    },
  };
}

function signIn(lifetime: AbortSignal, onDone: () => Promise<void>, connection?: () => Connection) {
  const initial = connection?.();
  const form = element('form', 'broker-auth');
  form.method = 'post';
  const fields = element('div', 'broker-fields');
  const provider = select(Object.entries(names));
  const name = input('text', true);
  const key = input('password', true);
  const billing = input('password');
  const keyField = field('API key', key);
  const billingField = field(initial?.billing ? 'Replace Exa billing key (optional)' : 'Exa billing key (optional)', billing);
  const auth = element('div', 'broker-auth-events');
  const linkRow = element('div', 'broker-link');
  const link = element('a');
  const code = element('code');
  const instructions = element('p', 'broker-note');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  linkRow.setAttribute('role', 'status');
  linkRow.hidden = true;
  linkRow.append(link, code, instructions);
  const prompts = new Map<string, { node: HTMLElement; input?: HTMLInputElement }>();
  const notice = status();
  const actions = element('div', 'broker-actions');
  const submit = button('Connect');
  const cancel = button('Cancel sign-in', () => stop('Sign-in canceled'));
  const selected = () => connection?.().provider ?? provider.value as BrokerProvider;
  if (!connection) {
    fields.append(field('Provider', provider), field('Connection name', name));
    enhanceSelect(provider);
  }
  fields.append(keyField, billingField);
  actions.append(submit, cancel);
  auth.append(linkRow);
  form.append(fields, actions, auth, notice);

  type Session = { id?: string; pending?: boolean; timer?: number; replies: Reply[] };
  let session: Session | undefined;

  function update() {
    const oauth = selected() === 'openai-codex';
    keyField.hidden = key.disabled = oauth;
    billingField.hidden = billing.disabled = selected() !== 'exa';
    submit.textContent = oauth ? 'Sign in to Codex' : connection ? 'Replace key' : 'Connect';
    submit.ariaDisabled = String(Boolean(session));
    provider.disabled = Boolean(session);
    key.readOnly = billing.readOnly = name.readOnly = Boolean(session);
    cancel.hidden = !oauth;
    cancel.ariaDisabled = String(!session);
  }

  function clearPrompt(id: string) {
    const prompt = prompts.get(id);
    if (!prompt) return;
    if (prompt.node.contains(document.activeElement)) cancel.focus({ preventScroll: true });
    if (prompt.input) prompt.input.value = '';
    prompt.node.remove();
    prompts.delete(id);
  }

  function clearAuth() {
    key.value = billing.value = '';
    linkRow.hidden = true;
    link.removeAttribute('href');
    code.textContent = instructions.textContent = '';
    for (const id of prompts.keys()) clearPrompt(id);
  }

  function end(message: string, error = false) {
    clearTimeout(session?.timer);
    if (session) session.replies.length = 0;
    session = undefined;
    clearAuth();
    update();
    if (!lifetime.aborted && document.activeElement === cancel) submit.focus({ preventScroll: true });
    report(notice, message, error);
  }

  function cancelLogin(login: string) {
    void request({ action: 'cancel', login }).catch(() => {});
  }

  function stop(message: string) {
    if (session?.id) cancelLogin(session.id);
    end(message);
  }

  function showPrompt(active: Session, { promptId, prompt }: Extract<ProviderEvent, { status: 'prompt' }>) {
    const login = active.id!;
    if (prompts.has(promptId)) return;
    const node = element('div', 'broker-prompt');
    const actions = element('div', 'broker-actions');
    function reply(answer: string) {
      if (session !== active || !prompts.has(promptId) || !answer.trim()) return;
      active.replies.push({ action: 'reply', login, promptId, answer });
      clearPrompt(promptId);
      pump(active);
    }
    if (prompt.type === 'select') {
      const choices = select(prompt.options.map(({ id, label, description }) => [id, description ? `${label} · ${description}` : label]));
      node.append(field(prompt.message, choices));
      enhanceSelect(choices);
      actions.append(button('Continue', () => reply(choices.value)));
      prompts.set(promptId, { node });
    } else {
      const answer = input(prompt.type === 'text' ? 'text' : 'password');
      answer.placeholder = prompt.placeholder ?? '';
      node.append(field(prompt.message, answer));
      if (prompt.type === 'manual_code') {
        const hint = element('p', 'broker-note', 'If localhost does not open, copy the full address and paste it here');
        hint.id = `broker-prompt-${++nextId}`;
        answer.setAttribute('aria-describedby', hint.id);
        node.append(hint);
      }
      actions.append(button('Continue', () => reply(answer.value)));
      answer.addEventListener('keydown', event => {
        if (event.key !== 'Enter' || event.isComposing) return;
        event.preventDefault();
        reply(answer.value);
      });
      prompts.set(promptId, { node, input: answer });
    }
    node.append(actions);
    auth.append(node);
  }

  function showLink(event: Extract<ProviderEvent, { status: 'url' | 'code' }>) {
    const url = URL.canParse(event.url) ? new URL(event.url) : null;
    if (url?.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid sign-in link');
    link.href = url.href;
    link.textContent = event.status === 'code' ? 'Open provider website and enter this code' : 'Open provider sign-in';
    code.textContent = event.status === 'code' ? event.code : '';
    code.hidden = event.status !== 'code';
    instructions.textContent = event.status === 'url' ? event.instructions ?? '' : '';
    linkRow.hidden = false;
  }

  function pump(active: Session) {
    if (session !== active || !active.id || active.pending) return;
    clearTimeout(active.timer);
    const reply = active.replies.shift();
    if (reply) void exchange(active, reply);
    else active.timer = window.setTimeout(() => void exchange(active, { action: 'poll', login: active.id! }), 1_000);
  }

  async function exchange(active: Session, action: Login | Reply | { action: 'poll'; login: string }) {
    active.pending = true;
    try {
      const result = await request(action, lifetime);
      if (session !== active) {
        if (action.action === 'login' && result.login) cancelLogin(result.login);
        return;
      }
      active.id = result.login ?? active.id;
      for (const event of result.events ?? []) {
        switch (event.status) {
          case 'url':
          case 'code': showLink(event); break;
          case 'progress': report(notice, event.message); break;
          case 'prompt': showPrompt(active, event); break;
          case 'dismiss': clearPrompt(event.promptId); break;
          case 'error': return end(event.error || 'Sign-in failed', true);
          case 'done':
            if (!connection) name.value = '';
            end(event.message || (connection ? 'Credential replaced' : 'Connection added'));
            await onDone();
            return;
        }
      }
      if (!active.id) throw new Error('No sign-in result');
    } catch (error) {
      if (session !== active) return;
      if (active.id) cancelLogin(active.id);
      end(wrapError(error, 'Sign-in failed'), true);
    } finally {
      active.pending = false;
      pump(active);
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (session) return;
    const providerId = selected();
    const saved = connection?.();
    const label = saved?.name ?? name.value.trim();
    if (!label) return report(notice, 'Enter a connection name', true);
    const method = providerId === 'openai-codex' ? 'oauth' : 'api_key';
    if (method === 'api_key' && !key.value.trim()) return report(notice, 'Enter an API key', true);
    const action: Login = { action: 'login', id: saved?.id, name: label, provider: providerId, method };
    if (method === 'api_key') action.key = key.value.trim();
    if (providerId === 'exa' && billing.value.trim()) action.billingKey = billing.value.trim();
    key.value = billing.value = '';
    session = { replies: [] };
    update();
    report(notice, 'Connecting…');
    void exchange(session, action);
  });
  provider.addEventListener('change', () => {
    clearAuth();
    report(notice, '');
    update();
  });
  update();
  return {
    form,
    busy: () => Boolean(session),
    clear() { stop(''); },
    update() {
      const title = billingField.firstChild;
      if (title) title.textContent = connection?.().billing ? 'Replace Exa billing key (optional)' : 'Exa billing key (optional)';
    },
  };
}

function connectionCard(initial: Connection, lifetime: AbortSignal, reload: () => Promise<void>, remove: () => void) {
  let saved = initial;
  let pending = false;
  let edits = 0;
  let dirty = false;
  const { node, summary } = disclosure('');
  node.classList.add('settings-card', 'broker-card');
  const title = element('strong');
  const provider = element('span', 'broker-note', names[initial.provider]);
  summary.append(title, provider);
  const form = element('form', 'broker-editor');
  form.method = 'post';
  const name = input('text', true);
  const limits = limitEditor(initial.provider);
  const exaHint = element('p', 'broker-note', 'Add an Exa billing key under Reauthenticate to set USD limits');
  const grants = element('fieldset', 'broker-grants');
  const rows = element('div', 'broker-grant-rows');
  const empty = element('p', 'broker-note', 'No agents available');
  grants.append(element('legend', '', 'Agent access'), rows, empty);
  const grantRows = new Map<string, ReturnType<typeof grantRow>>();
  let agents: Agent[] = [];

  function grantRow(id: string) {
    const row = element('div', 'broker-grant');
    const checkbox = input('checkbox');
    const name = element('span');
    const label = element('label', 'broker-check');
    label.append(checkbox, name);
    row.append(label);
    const limits = limitEditor(initial.provider, true);
    if (initial.provider === 'openrouter' || initial.provider === 'vercel-ai-gateway' || initial.provider === 'exa') row.append(limits.node);
    const show = () => limits.show(checkbox.checked && hasCostLimits(saved));
    checkbox.addEventListener('change', show);
    return { row, checkbox, name, limits, show, value: (): Grant => ({ agent: id, limits: limits.value() }) };
  }

  function update(connection: Connection, available: Agent[]) {
    saved = connection;
    agents = available;
    title.textContent = connection.name;
    auth.update();
    if (!dirty) {
      name.value = connection.name;
      limits.update(connection.limits);
    }
    limits.show(hasCostLimits(connection) || connection.provider === 'openai-codex' || connection.provider === 'opencode-go');
    exaHint.hidden = connection.provider !== 'exa' || connection.billing;
    const existing = new Map(connection.grants.map(grant => [grant.agent, grant.limits]));
    const visible = new Map(available.map(agent => [agent.id, agent.name]));
    for (const id of existing.keys()) if (!visible.has(id)) visible.set(id, 'Unavailable agent');
    for (const [id, name] of visible) {
      let row = grantRows.get(id);
      const initialize = !row;
      if (!row) {
        row = grantRow(id);
        grantRows.set(id, row);
        rows.append(row.row);
      }
      row.name.textContent = name;
      if (!dirty || initialize) {
        row.checkbox.checked = existing.has(id);
        row.limits.update(existing.get(id) ?? {});
      }
      row.show();
    }
    for (const [id, row] of grantRows) if (!visible.has(id)) {
      row.row.remove();
      grantRows.delete(id);
    }
    empty.hidden = Boolean(grantRows.size);
  }

  const auth = signIn(lifetime, reload, () => saved);
  const reauth = disclosure('Reauthenticate');
  reauth.node.append(auth.form);
  const notice = status();
  const actions = element('div', 'broker-actions');
  const save = button('Save');
  const refresh = button('Refresh catalog', () => {
    if (pending) return;
    void change({ action: 'refresh', id: saved.id }, 'Refreshing catalog…', 'Catalog refreshed');
  });
  const removeButton = button('Delete', () => {
    if (pending) return;
    if (auth.busy()) return report(notice, 'Finish or cancel sign-in first', true);
    if (window.confirm(`Delete “${saved.name}” and revoke all its agent access?`)) {
      void change({ action: 'remove', id: saved.id }, 'Deleting connection…', 'Connection deleted');
    }
  });
  removeButton.classList.add('broker-delete');
  refresh.hidden = initial.provider === 'exa';
  actions.append(save, refresh, removeButton);
  form.append(field('Connection name', name), limits.node, exaHint, grants, actions, notice);
  node.append(form, reauth.node);

  async function change(action: BrokerAction, progress: string, success: string) {
    const submitted = edits;
    pending = true;
    for (const control of [save, refresh, removeButton]) control.ariaDisabled = 'true';
    report(notice, progress);
    try {
      await request(action, lifetime);
      if (lifetime.aborted) return;
      if (action.action === 'remove') return remove();
      if (action.action === 'save') {
        dirty = edits !== submitted;
        update({ ...saved, name: action.name, limits: action.limits, grants: action.grants }, agents);
      }
      report(notice, success);
    } catch (error) {
      if (!lifetime.aborted) report(notice, wrapError(error, 'Could not update connection'), true);
    } finally {
      pending = false;
      for (const control of [save, refresh, removeButton]) control.removeAttribute('aria-disabled');
    }
  }

  form.addEventListener('input', () => { dirty = true; edits++; });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (pending) return;
    const label = name.value.trim();
    if (!label) return report(notice, 'Enter a connection name', true);
    const grants = agents.flatMap(({ id }) => {
      const row = grantRows.get(id);
      return row?.checkbox.checked ? [row.value()] : [];
    });
    void change({ action: 'save', id: saved.id, name: label, grants, limits: limits.value() }, 'Saving…', 'Connection saved');
  });
  return { node, update, clear: auth.clear };
}

function mountProviders(section: HTMLElement): Mount {
  const controller = new AbortController();
  const { signal } = controller;
  const heading = element('h2', '', 'Providers');
  heading.id = 'providers-title';
  section.setAttribute('aria-labelledby', heading.id);
  const trust = element('p', 'broker-note', 'Connect only credentials you trust this web host to store and use. Anyone with access to a granted agent can use the connection');
  const limits = element('p', 'broker-note', 'Limits are approximate and reset by UTC day or month. Subscription limits include all use of the selected account window. Leave room for requests in progress or set a hard cap with the provider');
  const list = element('div', 'settings-list');
  const notice = status();
  const add = disclosure('Add connection');
  add.node.classList.add('settings-card', 'broker-card');
  const auth = signIn(signal, reload);
  add.node.append(auth.form);
  section.append(heading, trust, limits, add.node, notice, list);
  const cards = new Map<string, ReturnType<typeof connectionCard>>();
  let loading: Promise<void> | undefined;

  function remove(id: string) {
    const card = cards.get(id)!;
    if (card.node.contains(document.activeElement)) add.summary.focus({ preventScroll: true });
    card.clear();
    card.node.remove();
    cards.delete(id);
  }

  async function load() {
    list.setAttribute('aria-busy', 'true');
    try {
      const { connections, agents } = await request({ action: 'list' }, signal);
      if (signal.aborted) return;
      const ordered = [...agents].sort((a, b) => a.name.localeCompare(b.name));
      const current = new Set(connections!.map(connection => connection.id));
      for (const id of cards.keys()) if (!current.has(id)) remove(id);
      for (const connection of connections!) {
        let card = cards.get(connection.id);
        if (!card) {
          card = connectionCard(connection, signal, reload, () => {
            remove(connection.id);
            report(notice, cards.size ? 'Connection deleted' : 'No connections');
          });
          cards.set(connection.id, card);
          list.append(card.node);
        }
        card.update(connection, ordered);
      }
      report(notice, cards.size ? '' : 'No connections');
    } catch (error) {
      if (!signal.aborted) report(notice, wrapError(error, 'Could not load connections'), true);
    } finally {
      list.removeAttribute('aria-busy');
    }
  }

  function refresh() {
    return loading ??= load().finally(() => { loading = undefined; });
  }

  async function reload() {
    await loading;
    if (!signal.aborted) await refresh();
  }

  return {
    refresh,
    clear() {
      controller.abort();
      auth.clear();
      for (const card of cards.values()) card.clear();
      section.replaceChildren();
    },
  };
}

function usageMetric(label: string, value: string, detail?: string) {
  const node = element('li', 'broker-metric');
  node.append(element('span', '', label), element('strong', 'broker-amount', value));
  if (detail) node.append(element('span', 'broker-note', detail));
  return node;
}

function usageCard() {
  const node = element('section', 'settings-card broker-usage-card');
  const title = element('h3');
  const provider = element('p', 'broker-note');
  const metrics = element('ul', 'broker-metrics');
  const warnings = element('p', 'broker-warning');
  const agents = element('ul', 'broker-usage-agents');
  const today = disclosure('Today by model');
  const rows = element('ul', 'broker-usage-rows');
  today.node.append(rows);
  node.append(title, provider, metrics, warnings, agents, today.node);

  function update(connection: Connection, data: ConnectionUsage | undefined, agentNames: Map<string, string>) {
    const label = (id: string) => agentNames.get(id) ?? 'Unavailable agent';
    const cost = hasCostLimits(connection);
    const totals = (meter: Meter) => `Today ${usd.format(meter.daily)} · This month ${usd.format(meter.monthly)}`;
    title.textContent = connection.name;
    provider.textContent = names[connection.provider];
    const items: HTMLElement[] = [];
    const notes: string[] = [];
    const value = data?.usage;
    if (value?.status === 'ok') {
      if ('balanceUsd' in value) items.push(usageMetric(value.provider === 'openrouter' ? 'Account credit balance (USD)' : 'Team credit balance (USD)', usd.format(value.balanceUsd)));
      else {
        for (const window of value.windows) {
          const feature = window.feature === 'spark' ? 'Spark · ' : window.feature === 'additional' ? 'Additional · ' : '';
          const remaining = Math.min(100, Math.max(0, 100 - window.usedPercent));
          const detail = window.exhausted ? 'Rate limited' : window.resetsAt === undefined ? undefined :
            window.resetsAt <= Date.now() ? 'Reset time passed' : `Resets ${resetDate.format(window.resetsAt)}`;
          items.push(usageMetric(feature + windows[window.window], `${remaining > 0 && remaining < 0.1 ? '<0.1' : number.format(remaining)}% remaining`, detail));
        }
        if (value.provider === 'openai-codex' && value.resetCredits !== undefined) items.push(usageMetric('Reset credits', number.format(value.resetCredits)));
        if (value.provider === 'openai-codex' && value.spendBlocked) notes.push('Workspace spend limit reached');
      }
    } else if (value?.status === 'expired') {
      notes.push(value.reauthRequired ? 'Sign in to Codex again in Settings → Providers' : 'Refresh usage after the next successful Codex request');
    } else if (value && value.status !== 'not_configured') {
      notes.push(value.status === 'denied' ? 'Usage unavailable with the saved credential' : 'Provider usage unavailable');
    }
    if (connection.provider === 'exa' && connection.billing) {
      if (data?.exaBalance == null) notes.push('Exa credit balance unavailable');
      else items.push(usageMetric('Team credit balance (USD)', usd.format(data.exaBalance)));
    }
    if (cost && data) items.push(usageMetric('Estimated spend today', usd.format(data.meter.daily)), usageMetric('Estimated spend this month', usd.format(data.meter.monthly)));
    if (data && connection.limits.window) {
      items.push(usageMetric('Points used today', number.format(data.meter.daily)), usageMetric('Points used this month', number.format(data.meter.monthly)));
    }
    if (data?.meter.blocked) notes.push(data.meter.blocked);
    metrics.replaceChildren(...items);
    warnings.textContent = notes.join(' · ');
    agents.replaceChildren(...connection.grants.map(({ agent }) => {
      const meter = data?.agents[agent];
      const row = element('li');
      row.append(element('span', 'broker-agent', label(agent)));
      if (cost && meter) row.append(element('span', 'broker-note', totals(meter)));
      if (meter?.blocked) row.append(element('span', 'broker-warning', meter.blocked));
      return row;
    }));
    rows.replaceChildren(...(data?.today ?? []).map(metric => {
      const row = element('li');
      const spend = cost || metric.cost > 0 ? ` · ${usd.format(metric.cost)}` : '';
      row.append(element('span', 'broker-agent', label(metric.agent)), element('span', '', metric.model),
        element('span', 'broker-note', `${number.format(metric.calls)} calls · ${number.format(metric.tokens)} tokens${spend}`));
      return row;
    }));
    today.node.hidden = !rows.childElementCount;
  }
  return { node, update };
}

function mountUsage(section: HTMLElement): Mount {
  const controller = new AbortController();
  const { signal } = controller;
  const title = element('h3', '', 'Your provider connections');
  const results = element('div', 'settings-list');
  const notice = status();
  section.append(title, notice, results);
  const cards = new Map<string, ReturnType<typeof usageCard>>();
  let loading: Promise<void> | undefined;

  async function load() {
    results.setAttribute('aria-busy', 'true');
    try {
      const result = await request({ action: 'usage' }, signal);
      const connections = result.connections ?? (await request({ action: 'list' }, signal)).connections!;
      if (signal.aborted) return;
      const scroller = section.closest<HTMLElement>('.settings-content');
      const scrollTop = scroller?.scrollTop ?? 0;
      const agents = new Map(result.agents.map(agent => [agent.id, agent.name]));
      const data = new Map(result.usage!.map(row => [row.id, row]));
      const current = new Set(connections.map(connection => connection.id));
      for (const [id, card] of cards) if (!current.has(id)) {
        card.node.remove();
        cards.delete(id);
      }
      for (const connection of connections) {
        let card = cards.get(connection.id);
        if (!card) {
          card = usageCard();
          cards.set(connection.id, card);
          results.append(card.node);
        }
        card.update(connection, data.get(connection.id), agents);
      }
      report(notice, cards.size ? '' : 'No connections');
      if (scroller && !section.closest('[hidden]')) scroller.scrollTop = scrollTop;
    } catch (error) {
      if (signal.aborted) return;
      report(notice, wrapError(error, cards.size ? 'Could not refresh usage. Showing previous results' : 'Could not load usage'), true);
    } finally {
      results.removeAttribute('aria-busy');
    }
  }

  return {
    refresh() { return loading ??= load().finally(() => { loading = undefined; }); },
    clear() {
      controller.abort();
      section.replaceChildren();
    },
  };
}
