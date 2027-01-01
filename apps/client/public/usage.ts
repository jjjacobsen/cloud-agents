import type { ProviderUsage, UsageProvider, UsageResult, UsageWindow } from '../../../packages/protocol/usage.ts';
import { setupProviderUsage } from './providers.ts';

type Agent = { id: string; name: string };
type AgentUsage = { agent: Agent } & (UsageResult | { error: string; accessRevoked?: true });
type Snapshot = { usage: ProviderUsage; fetchedAt: number };
type UsageGroup = Snapshot & { names: string[]; stale?: true };
type UsageCache = Map<string, Map<UsageProvider, Snapshot>>;

const providers: Record<UsageProvider, string> = {
  'openai-codex': 'OpenAI Codex',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  'vercel-ai-gateway': 'Vercel AI Gateway',
};
const windows = { primary: 'Primary', secondary: 'Secondary', rolling: '5h window', weekly: 'Weekly', monthly: 'Monthly' };
const providerStatus = { denied: 'Access denied', unavailable: 'Usage unavailable', not_configured: '' };
const statusRank = { not_configured: 0, unavailable: 1, expired: 2, denied: 2, ok: 3 };
const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const resetDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' });
let usage: ReturnType<typeof mountUsage> | undefined;

export function setupUsage(admin: boolean) {
  void (usage ??= mountUsage(admin)).refresh();
}

export function clearUsage() {
  usage?.clear();
  usage = undefined;
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function duration(minutes: number) {
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  if (days) return hours ? `${days}d ${hours}h` : `${days}d`;
  minutes %= 60;
  if (hours) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

function resetTime(timestamp: number, now: number) {
  const label = timestamp <= now ? 'Reset time passed' : `Resets ${resetDate.format(timestamp)}`;
  const time = element('time', 'usage-meta', label);
  time.dateTime = new Date(timestamp).toISOString();
  time.title = date.format(timestamp);
  return time;
}

function addRemaining(metric: HTMLElement, remaining: number, limited = false) {
  const percent = Math.max(0, Math.min(100, remaining));
  const label = percent > 0 && percent < 0.1 ? '<0.1' : number.format(percent);
  if (limited) metric.dataset.limited = '';
  const amount = element('p', 'usage-remaining');
  amount.append(element('strong', '', `${label}%`), ' remaining');
  const meter = element('meter', 'usage-meter');
  meter.max = 100;
  meter.value = percent;
  meter.setAttribute('aria-hidden', 'true');
  metric.append(amount, meter);
  if (limited) metric.append(element('p', 'usage-limited', 'Rate limited'));
}

function windowMetric(window: UsageWindow, now: number) {
  const length = window.durationSeconds;
  const label = length ? `${length < 60 ? `${length}s` : duration(Math.floor(length / 60))} window` : windows[window.window];
  const feature = window.feature === 'spark' ? 'Spark · ' : window.feature === 'additional' ? 'Additional · ' : '';
  const metric = element('li', 'usage-metric');
  metric.append(element('p', 'usage-label', feature + label));
  addRemaining(metric, 100 - window.usedPercent, window.exhausted);
  if (window.resetsAt !== undefined) metric.append(resetTime(window.resetsAt, now));
  return metric;
}

function creditMetric(label: string, balanceUsd: number) {
  const metric = element('li', 'usage-metric');
  metric.append(element('p', 'usage-label', label), element('strong', 'usage-amount', usd.format(balanceUsd)));
  return metric;
}

function groupRow(group: UsageGroup, now: number) {
  const row = element('li', 'usage-group');
  const { usage, names, stale, fetchedAt } = group;
  const title = element('div', '');
  const agents = element('ul', 'usage-agents');
  agents.setAttribute('role', 'list');
  agents.append(...names.map(name => element('li', 'usage-agent', name)));
  title.append(agents);
  if (stale) {
    const time = element('time', 'usage-meta', `Previous result · ${resetDate.format(fetchedAt)}`);
    time.dateTime = new Date(fetchedAt).toISOString();
    time.title = date.format(fetchedAt);
    title.append(time);
  }
  row.append(title);
  if (usage.status === 'expired') {
    const reauth = usage.reauthRequired;
    const message = reauth ? 'Sign in to Codex again to view usage' : 'Refresh usage after this agent’s next successful Codex request';
    row.append(element('p', reauth ? 'usage-unavailable' : 'usage-meta', message));
    return row;
  }
  if (usage.status !== 'ok') {
    const credit = usage.provider === 'openrouter' || usage.provider === 'vercel-ai-gateway';
    const message = credit ? (usage.status === 'denied' ? 'Credit balance unavailable with the saved credential' : 'Credit balance unavailable') : providerStatus[usage.status];
    row.append(element('p', 'usage-unavailable', message));
    return row;
  }
  if (usage.provider === 'openai-codex' && usage.spendBlocked) {
    row.append(element('p', 'usage-limited', 'Workspace spend limit reached'));
  }
  const metrics = element('ul', 'usage-metrics');
  if ('balanceUsd' in usage) {
    metrics.append(creditMetric(usage.provider === 'openrouter' ? 'Account credit balance (USD)' : 'Team credit balance (USD)', usage.balanceUsd));
  } else {
    metrics.append(...usage.windows.map(window => windowMetric(window, now)));
    if (usage.provider === 'openai-codex' && usage.resetCredits !== undefined) {
      const credits = element('li', 'usage-metric');
      credits.append(element('p', 'usage-label', 'Reset credits'), element('strong', 'usage-amount', String(usage.resetCredits)));
      metrics.append(credits);
    }
  }
  row.append(metrics);
  return row;
}

function providerCard(name: string, groups: Map<string, UsageGroup>, now: number) {
  const card = element('section', 'settings-card usage-provider');
  const rows = element('ul', 'usage-groups');
  rows.append(...Array.from(groups.values(), group => groupRow(group, now)));
  card.append(element('h3', '', name), rows);
  return card;
}

function normalizeUsage(usage: ProviderUsage): ProviderUsage {
  if (usage.status === 'ok' && (usage.provider === 'openrouter' || usage.provider === 'vercel-ai-gateway') && !Number.isFinite(usage.balanceUsd)) {
    return { provider: usage.provider, status: 'unavailable', keyGroup: usage.keyGroup };
  }
  return usage;
}

function render(results: HTMLElement, agents: AgentUsage[], previous: UsageCache, exa?: number | null) {
  const groups = new Map<UsageProvider, Map<string, UsageGroup>>();
  const stale: { agent: Agent; snapshot: Snapshot; live?: UsageGroup }[] = [];
  const issues = element('ul', 'usage-issues');
  const ids = new Set(agents.map(({ agent }) => agent.id));
  for (const id of previous.keys()) if (!ids.has(id)) previous.delete(id);

  function accounts(provider: UsageProvider) {
    let rows = groups.get(provider);
    if (!rows) groups.set(provider, rows = new Map());
    return rows;
  }

  for (const result of agents) {
    const { agent } = result;
    let saved = previous.get(agent.id);
    if (!saved) previous.set(agent.id, saved = new Map());
    if ('error' in result) {
      issues.append(element('li', '', `${agent.name} · ${result.error}`));
      for (const snapshot of saved.values()) stale.push({ agent, snapshot });
      continue;
    }
    const { fetchedAt } = result;
    for (const entry of result.providers) {
      const usage = normalizeUsage(entry);
      const { provider, status } = usage;
      if (status !== 'ok' && status !== 'unavailable') saved.delete(provider);
      if (status === 'not_configured') continue;
      const rows = accounts(provider);
      const account = usage.provider === 'openai-codex' ? (usage.status === 'ok' ? usage.accountKey : undefined) : usage.keyGroup;
      const key = account ? `account:${account}` : `agent:${agent.id}`;
      const sample = { usage, fetchedAt };
      let live = rows.get(key);
      if (!live) rows.set(key, live = { names: [agent.name], ...sample });
      else {
        live.names.push(agent.name);
        const rank = statusRank[status] - statusRank[live.usage.status];
        // Prefer a successful snapshot. Never sum balances or allowances.
        if (rank > 0 || rank === 0 && fetchedAt > live.fetchedAt) Object.assign(live, sample);
      }
      if (status === 'ok') {
        const { keyGroup: _, ...data } = usage;
        if (data.provider === 'openai-codex') delete data.accountKey;
        saved.set(provider, { usage: data, fetchedAt });
      } else if (status === 'unavailable') {
        const snapshot = saved.get(provider);
        if (snapshot) stale.push({ agent, snapshot, live });
      }
    }
  }
  for (const { agent, snapshot, live } of stale) {
    // A previous snapshot cannot identify the current key. Keep it per agent.
    if (!live || live.usage.status === 'unavailable') {
      accounts(snapshot.usage.provider).set(`stale:${agent.id}`, { names: [agent.name], ...snapshot, stale: true });
    }
  }
  const content: HTMLElement[] = [];
  const now = Date.now();
  for (const provider of Object.keys(providers) as UsageProvider[]) {
    const rows = groups.get(provider);
    if (rows) content.push(providerCard(providers[provider], rows, now));
  }
  if (exa !== undefined) {
    const card = element('section', 'settings-card usage-provider');
    const metrics = element('ul', 'usage-metrics');
    metrics.append(exa === null ? element('li', 'usage-unavailable', 'Credit balance unavailable')
      : creditMetric('Team credit balance (USD)', exa));
    card.append(element('h3', '', 'Exa'), metrics);
    content.push(card);
  }
  if (issues.children.length) {
    const card = element('section', 'settings-card usage-provider');
    card.append(element('h3', '', 'Agents without current usage data'), issues);
    content.push(card);
  }
  results.replaceChildren(...content);
  if (!agents.length && !content.length) return 'No agents';
  if (!content.length) return 'No providers configured';
  return '';
}

function request(path: string, lifetime: AbortSignal, options?: RequestInit) {
  return fetch(path, { ...options, cache: 'no-store', signal: AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]) });
}

async function loadAgent(agent: Agent, challenge: string, signal: AbortSignal): Promise<AgentUsage> {
  try {
    const response = await request(`/api/usage/${encodeURIComponent(agent.id)}`, signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge }),
    });
    if (response.status === 401 || response.status === 403) return { agent, error: 'Admin access required', accessRevoked: true };
    const result: UsageResult | { error: string } = await response.json();
    if ('error' in result || response.ok) return { agent, ...result };
  } catch {
    // A failed agent must not hide the other results.
  }
  return { agent, error: 'Could not load usage' };
}

function mountUsage(admin: boolean) {
  const panel = document.querySelector<HTMLElement>('#usage-panel')!;
  const button = panel.querySelector<HTMLButtonElement>('#refresh-usage')!;
  const progress = panel.querySelector('.usage-progress')!;
  const section = panel.querySelector<HTMLElement>('#usage')!;
  const status = section.querySelector('.usage-status')!;
  const results = section.querySelector<HTMLElement>('.usage-results')!;
  const scroller = panel.parentElement!;
  const previous: UsageCache = new Map();
  const controller = new AbortController();
  const { signal } = controller;
  section.hidden = !admin;

  function denyAccess() {
    previous.clear();
    results.replaceChildren();
    status.setAttribute('data-error', '');
    status.textContent = 'Only administrators can view VM-local and installation usage';
  }

  async function refreshLegacy() {
    results.setAttribute('aria-busy', 'true');
    try {
      const response = await request('/api/usage', signal);
      if (signal.aborted) return;
      if (response.status === 401 || response.status === 403) return denyAccess();
      if (!response.ok) throw new Error();
      const { agents, exa }: { agents: Agent[]; exa?: number | null } = await response.json();
      signal.throwIfAborted();
      agents.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      const challenge = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
      const batch = await Promise.all(agents.map(agent => loadAgent(agent, challenge, signal)));
      if (signal.aborted) return;
      if (batch.some(result => 'error' in result && result.accessRevoked)) return denyAccess();
      const scrollTop = scroller.scrollTop;
      status.removeAttribute('data-error');
      status.textContent = render(results, batch, previous, exa);
      if (!panel.hidden) scroller.scrollTop = scrollTop;
    } catch {
      if (signal.aborted) return;
      status.setAttribute('data-error', '');
      status.textContent = results.childElementCount ? 'Could not refresh VM usage. Showing previous results' : 'Could not load VM usage';
    } finally {
      if (!signal.aborted) results.removeAttribute('aria-busy');
    }
  }

  function endRefresh() {
    button.removeAttribute('aria-disabled');
    progress.textContent = '';
  }

  async function refresh() {
    if (button.ariaDisabled === 'true') return;
    button.ariaDisabled = 'true';
    progress.textContent = 'Refreshing…';
    try {
      await Promise.all([setupProviderUsage(), admin ? refreshLegacy() : undefined]);
    } finally {
      if (!signal.aborted) endRefresh();
    }
  }

  button.addEventListener('click', () => void refresh(), { signal });
  return {
    refresh,
    clear() {
      controller.abort();
      previous.clear();
      section.hidden = true;
      results.replaceChildren();
      results.removeAttribute('aria-busy');
      status.textContent = '';
      status.removeAttribute('data-error');
      endRefresh();
    },
  };
}
