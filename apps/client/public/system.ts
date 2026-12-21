type Agent = { id: string; name: string; revision: string; status: string };
type Host = { id: string; revision: string; online: boolean; agents: Agent[] };
type SystemStatus = { web: string; hosts: Host[]; system: string };

let refreshSystem: (() => Promise<void>) | undefined;

export function setupSystem() {
  void (refreshSystem ??= mountSystem())();
}

function componentRow(name: string, revision: string, status: string, agent = false) {
  const row = document.createElement('tr');
  const component = document.createElement('th');
  component.scope = 'row';
  component.textContent = name;
  if (agent) component.className = 'system-agent';
  row.append(component);
  const cell = row.insertCell();
  if (revision === 'unknown') cell.textContent = 'Unknown';
  else {
    const hash = document.createElement('code');
    hash.textContent = revision.slice(0, 8);
    hash.title = revision;
    cell.append(hash);
  }
  row.insertCell().textContent = status;
  return row;
}

function mountSystem() {
  const panel = document.querySelector<HTMLElement>('#system')!;
  const table = panel.querySelector('table')!;
  const rows = table.tBodies[0];
  const message = panel.querySelector('[role="status"]')!;
  const instructions = panel.querySelector<HTMLElement>('#system-instructions')!;
  const text = instructions.querySelector('p')!;
  const visible = () => !panel.closest('[hidden]') && !document.hidden;
  let timer: number | undefined;
  let refreshing = false;
  let previous = '';

  async function refresh() {
    window.clearTimeout(timer);
    if (!visible() || refreshing) return;
    refreshing = true;
    try {
      const response = await fetch('/api/system', { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error();
      const { web, hosts, system }: SystemStatus = await response.json();
      if (!visible()) return;
      const key = JSON.stringify([web, hosts]);
      if (key !== previous) {
        const status = (state: string, revision: string) => {
          const label = state[0].toUpperCase() + state.slice(1);
          if (revision === 'unknown' || web === 'unknown' || revision === web) return label;
          return `${label} · ${state === 'stopped' ? 'Update pending' : 'Revision mismatch'}`;
        };
        rows.replaceChildren(componentRow('Web app', web, 'Online'), ...hosts.flatMap(host => [
          componentRow(`Host: ${host.id}`, host.revision, status(host.online ? 'online' : 'offline', host.revision)),
          ...host.agents.map(agent => componentRow(agent.name, agent.revision, status(agent.status, agent.revision), true)),
        ]));
        previous = key;
      }
      if (text.textContent !== system) text.textContent = system;
      if (instructions.hidden) instructions.hidden = false;
      if (table.hidden) {
        message.removeAttribute('data-error');
        message.textContent = '';
        table.hidden = false;
      }
    } catch {
      if (!visible()) return;
      if (!table.hidden) table.hidden = true;
      if (!message.hasAttribute('data-error')) {
        message.setAttribute('data-error', '');
        message.textContent = 'Could not load system status';
      }
    } finally {
      refreshing = false;
      if (visible()) timer = window.setTimeout(refresh, 5_000);
    }
  }

  document.addEventListener('visibilitychange', () => void refresh());
  return refresh;
}
