import type { ResourceMachine as Machine, Resources } from '../../../packages/protocol/index.ts';

const kinds = { client: 'Client server', host: 'Host', agent: 'Agent VM' };
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function bytes(value: number) {
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return { amount: number.format(value), unit: units[unit] };
}

function setText(element: Element, text: string) {
  if (element.textContent !== text) element.textContent = text;
}

function setMetric(metric: Element, amount: string, percent = 0) {
  setText(metric.querySelector('.resource-value')!, amount);
  const meter = metric.querySelector('meter')!;
  const value = Math.max(0, Math.min(100, percent));
  if (meter.value !== value) meter.value = value;
  const level = value >= 90 ? 'critical' : value >= 80 ? 'warning' : '';
  if (meter.dataset.level !== level) meter.dataset.level = level;
}

function setCapacity(metric: Element, capacity?: Resources['memory']) {
  if (!capacity) return setMetric(metric, '—');
  const { used, total } = capacity;
  const current = bytes(used);
  const limit = bytes(total);
  const unit = current.unit === limit.unit ? '' : ` ${current.unit}`;
  setMetric(metric, `${current.amount}${unit} / ${limit.amount} ${limit.unit}`, total > 0 ? used / total * 100 : 0);
}

function updateCard(card: HTMLElement, { name, kind, host, resources, isolationFailed, recommendation }: Machine) {
  const heading = card.querySelector('h3')!;
  const detail = card.querySelector<HTMLParagraphElement>('header p')!;
  card.toggleAttribute('data-hosted', host !== undefined);
  detail.toggleAttribute('data-isolation-failed', Boolean(isolationFailed));
  const description = isolationFailed ? 'KVM isolation not verified' : [kinds[kind], !resources && 'Unavailable', host].filter(Boolean).join(' · ');
  setText(heading, name);
  setText(detail, description);
  if (heading.title !== name) heading.title = name;
  if (detail.title !== description) detail.title = description;
  const [cpu, ram, disk] = card.querySelectorAll('.resource-metric');
  const usage = resources?.cpu;
  setMetric(cpu, usage == null ? '—' : `${number.format(usage)}%`, usage ?? 0);
  setCapacity(ram, resources?.memory);
  setCapacity(disk, resources?.disk);
  if (kind === 'agent') {
    const sizing = card.querySelector('.resource-recommendation')!;
    sizing.toggleAttribute('hidden', !recommendation);
    if (recommendation) {
      const { cpus, memory, disk } = recommendation;
      setText(sizing.querySelector('p')!, `CPU: ${number.format(cpus)} · RAM: ${number.format(memory)} GiB · Disk: ${number.format(disk)} GiB`);
    }
  }
}

export function setupResources() {
  const panel = document.querySelector('#resources')!;
  const status = panel.querySelector('[role="status"]')!;
  const list = panel.querySelector('.resource-list')!;
  const template = panel.querySelector('template')!;
  const cards = new Map<string, HTMLElement>();
  let active = false;
  let timer: number | undefined;
  let request: AbortController | undefined;

  function render(machines: Machine[]) {
    const key = ({ kind, id }: Machine) => `${kind}:${id}`;
    const ids = new Set(machines.map(key));
    for (const [id, card] of cards) {
      if (ids.has(id)) continue;
      card.remove();
      cards.delete(id);
    }
    let next = list.firstElementChild;
    for (const machine of machines) {
      const id = key(machine);
      let card = cards.get(id);
      if (!card) {
        card = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
        card.dataset.kind = machine.kind;
        if (machine.kind === 'agent') {
          card.insertAdjacentHTML('beforeend', '<details class="resource-recommendation" hidden><summary>Recommended size</summary><p></p></details>');
        }
        cards.set(id, card);
      }
      updateCard(card, machine);
      if (card !== next) list.insertBefore(card, next);
      next = card.nextElementSibling;
    }
  }

  function stop() {
    window.clearInterval(timer);
    timer = undefined;
    request?.abort();
    request = undefined;
  }

  async function refresh() {
    if (!active || document.hidden || request) return;
    const pending = request = new AbortController();
    try {
      const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(8_000)]);
      const response = await fetch('/api/resources', { cache: 'no-store', signal });
      if (pending.signal.aborted) return;
      if (response.status === 401 || response.status === 403) {
        render([]);
        setText(status, 'Admin access required');
        stop();
        return;
      }
      if (!response.ok) throw new Error();
      const { machines }: { machines: Machine[] } = await response.json();
      if (pending.signal.aborted) return;
      render(machines);
      setText(status, machines.length ? '' : 'No machines');
    } catch {
      if (!pending.signal.aborted) setText(status, cards.size ? 'Could not refresh resources' : 'Could not load resources');
    } finally {
      if (request === pending) request = undefined;
    }
  }

  function syncPolling() {
    stop();
    if (!active || document.hidden) return;
    void refresh();
    timer = window.setInterval(refresh, 10_000);
  }

  document.addEventListener('visibilitychange', syncPolling);
  return {
    show(visible: boolean) {
      active = visible;
      syncPolling();
    },
    reset() {
      active = false;
      stop();
      render([]);
      setText(status, 'Loading resources…');
    },
  };
}
