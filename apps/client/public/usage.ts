import type { ProviderUsage, UsageProvider, UsageResult, UsageWindow } from '../../../packages/protocol/usage.ts';

type Agent = { id: string; name: string };
type AgentUsage = { agent: Agent } & (UsageResult | { error: string });
type UsageGroup = { names: string[]; usage: ProviderUsage; fetchedAt: number };

const providers: Record<UsageProvider, string> = {
  'openai-codex': 'OpenAI Codex',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
};
const windows = { primary: 'Primary', secondary: 'Secondary', rolling: '5h window', weekly: 'Weekly', monthly: 'Monthly' };
const providerStatus = { expired: 'Access token expired. Refresh after the next turn or sign in again', denied: 'Access denied', unavailable: 'Usage unavailable', not_configured: '' };
const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 6 });
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const resetDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' });
let refreshUsage: (() => Promise<void>) | undefined;

export function setupUsage() {
  void (refreshUsage ??= mountUsage())();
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

function routerMetrics(usage: Extract<ProviderUsage, { provider: 'openrouter'; status: 'ok' }>, now: number) {
  const { usageUsd, limitUsd, remainingUsd, resetsAt } = usage;
  const cap = element('li', 'usage-metric');
  cap.append(element('p', 'usage-label', 'Key cap'));
  if (limitUsd === null) {
    cap.append(element('p', 'usage-meta', 'No key cap'));
  } else {
    if (limitUsd > 0 && remainingUsd !== null) addRemaining(cap, 100 * remainingUsd / limitUsd);
    const limit = usd.format(limitUsd);
    cap.append(element('p', 'usage-meta', remainingUsd === null ? `${limit} · Remaining unknown` : `${usd.format(remainingUsd)} left of ${limit}`));
    if (resetsAt !== undefined) cap.append(resetTime(resetsAt, now));
  }
  const spend = element('li', 'usage-metric');
  spend.append(element('p', 'usage-label', 'Lifetime credit usage'), element('strong', 'usage-amount', usd.format(usageUsd)));
  return [cap, spend];
}

function groupRow(group: UsageGroup, now: number) {
  const row = element('li', 'usage-group');
  const { usage, names } = group;
  row.append(element('p', 'usage-agents', names.join(', ')));
  if (usage.status !== 'ok') {
    row.append(element('p', 'usage-unavailable', providerStatus[usage.status]));
    return row;
  }
  if (usage.provider === 'openai-codex' && usage.spendBlocked) {
    row.append(element('p', 'usage-limited', 'Workspace spend limit reached'));
  }
  const metrics = element('ul', 'usage-metrics');
  if (usage.provider === 'openrouter') metrics.append(...routerMetrics(usage, now));
  else {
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

function render(results: HTMLElement, agents: AgentUsage[]) {
  const groups = new Map<UsageProvider, Map<string, UsageGroup>>();
  const issues = element('ul', 'usage-issues');
  for (const result of agents) {
    const { agent } = result;
    if ('error' in result) {
      issues.append(element('li', '', `${agent.name} · ${result.error}`));
      continue;
    }
    for (const usage of result.providers) {
      if (usage.status === 'not_configured') continue;
      let accounts = groups.get(usage.provider);
      if (!accounts) groups.set(usage.provider, accounts = new Map());
      const account = usage.provider === 'openai-codex' && usage.status === 'ok' ? usage.accountKey : undefined;
      const key = account ? `account:${account}` : `agent:${agent.id}`;
      const group = accounts.get(key);
      if (!group) accounts.set(key, { names: [agent.name], usage, fetchedAt: result.fetchedAt });
      else {
        group.names.push(agent.name);
        // Use the latest snapshot of this allowance, not the sum of its agents.
        if (result.fetchedAt > group.fetchedAt) {
          group.usage = usage;
          group.fetchedAt = result.fetchedAt;
        }
      }
    }
  }
  const content: HTMLElement[] = [];
  const now = Date.now();
  for (const provider of Object.keys(providers) as UsageProvider[]) {
    const accounts = groups.get(provider);
    if (accounts) content.push(providerCard(providers[provider], accounts, now));
  }
  if (issues.children.length) {
    const card = element('section', 'settings-card usage-provider');
    card.append(element('h3', '', 'Agents without usage data'), issues);
    content.push(card);
  }
  results.replaceChildren(...content);
  if (!agents.length) return 'No agents';
  if (!content.length) return 'No providers configured';
  return '';
}

function request(path: string) {
  return fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
}

async function loadAgent(agent: Agent): Promise<AgentUsage> {
  try {
    const response = await request(`/api/usage/${encodeURIComponent(agent.id)}`);
    const result: UsageResult | { error: string } = await response.json();
    if ('error' in result || response.ok) return { agent, ...result };
  } catch {
    // A failed agent must not hide the other results.
  }
  return { agent, error: 'Could not load usage' };
}

function mountUsage() {
  const section = document.querySelector<HTMLElement>('#usage')!;
  section.innerHTML = `
    <header class="usage-header">
      <h2 id="usage-title">Usage</h2>
      <button type="button" class="secondary">Refresh</button>
    </header>
    <div class="settings-list usage-results"></div>
    <p class="save-status usage-status" role="status"></p>`;
  section.setAttribute('aria-labelledby', 'usage-title');
  const button = section.querySelector('button')!;
  const status = section.querySelector('.usage-status')!;
  const results = section.querySelector<HTMLElement>('.usage-results')!;

  async function refresh() {
    if (button.hasAttribute('aria-disabled')) return;
    button.setAttribute('aria-disabled', 'true');
    results.setAttribute('aria-busy', 'true');
    status.removeAttribute('data-error');
    status.textContent = results.childElementCount ? 'Refreshing usage…' : 'Loading usage…';
    try {
      const response = await request('/api/usage');
      if (response.status === 401 || response.status === 403) {
        results.replaceChildren();
        status.setAttribute('data-error', '');
        status.textContent = 'Only administrators can view usage';
        return;
      }
      if (!response.ok) throw new Error();
      const { agents }: { agents: Agent[] } = await response.json();
      agents.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      status.textContent = render(results, await Promise.all(agents.map(loadAgent)));
    } catch {
      status.setAttribute('data-error', '');
      status.textContent = results.childElementCount ? 'Could not refresh usage. Showing previous results' : 'Could not load usage';
    } finally {
      results.removeAttribute('aria-busy');
      button.removeAttribute('aria-disabled');
    }
  }

  button.addEventListener('click', () => void refresh());
  return refresh;
}
