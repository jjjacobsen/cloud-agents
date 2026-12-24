import type { McpRequest, McpResult, McpServer } from '../../../packages/protocol/mcp.ts';

const editors = new WeakMap<HTMLElement, string>();

export function setupMcp(section: HTMLElement, id: string) {
  if (editors.get(section) === id) return;
  editors.set(section, id);
  section.classList.add('mcp-settings');
  section.innerHTML = `
    <h3>MCP servers</h3>
    <fieldset class="mcp-fields" hidden>
      <ul class="mcp-servers" aria-label="Saved MCP servers" hidden></ul>
      <form class="mcp-form" method="post" autocomplete="off">
        <label>Name<input class="mcp-name" required maxlength="40" pattern="[a-z0-9]+(?:-[a-z0-9]+)*" autocapitalize="none" spellcheck="false"></label>
        <label>HTTPS URL<input type="url" required maxlength="2048" autocapitalize="none" spellcheck="false"></label>
        <label>Bearer token<input type="password" placeholder="Optional" autocomplete="new-password" maxlength="4096" spellcheck="false"></label>
        <div class="mcp-actions">
          <label class="mcp-clear" hidden><input type="checkbox"> Remove saved token</label>
          <button class="secondary" type="submit">Add server</button>
          <button class="secondary mcp-cancel" type="button" hidden>Cancel</button>
        </div>
      </form>
    </fieldset>
    <p class="save-status" role="status"></p>
    <ul class="mcp-tools" aria-label="Available MCP tools" hidden></ul>
    <button class="secondary mcp-retry" type="button" hidden>Reload servers</button>`;

  const fields = section.querySelector('fieldset')!;
  const list = section.querySelector<HTMLUListElement>('.mcp-servers')!;
  const tools = section.querySelector<HTMLUListElement>('.mcp-tools')!;
  const form = section.querySelector('form')!;
  const name = form.querySelector<HTMLInputElement>('.mcp-name')!;
  const url = form.querySelector<HTMLInputElement>('input[type="url"]')!;
  const token = form.querySelector<HTMLInputElement>('input[type="password"]')!;
  const clear = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const cancel = form.querySelector<HTMLButtonElement>('.mcp-cancel')!;
  const status = section.querySelector('.save-status')!;
  const retry = section.querySelector<HTMLButtonElement>('.mcp-retry')!;
  const rows = new Map<string, { row: HTMLLIElement; update(server: McpServer): void }>();

  function edit(server?: McpServer) {
    form.reset();
    name.value = server?.name ?? '';
    name.readOnly = Boolean(server);
    url.value = server?.url ?? '';
    token.placeholder = server?.hasToken ? 'Leave blank to keep token' : 'Optional';
    clear.parentElement!.hidden = !server?.hasToken;
    save.textContent = server ? 'Save server' : 'Add server';
    cancel.hidden = !server;
  }

  function button(label: string, key: string, click: () => void) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = label;
    button.setAttribute('aria-label', `${label} ${key}`);
    button.addEventListener('click', click);
    return button;
  }

  function createRow(server: McpServer) {
    const key = server.name;
    const row = document.createElement('li');
    const detail = document.createElement('div');
    const name = document.createElement('strong');
    const address = document.createElement('code');
    const actions = document.createElement('span');
    name.textContent = key;
    detail.append(name, address);
    actions.append(
      button('Test', key, () => void request({ action: 'test', name: key })),
      button('Edit', key, () => { edit(server); url.focus(); }),
      button('Remove', key, () => void request({ action: 'remove', name: key })),
    );
    row.append(detail, actions);
    return { row, update(next: McpServer) { server = next; address.textContent = next.url; } };
  }

  function render(servers: McpServer[]) {
    const names = new Set(servers.map(server => server.name));
    for (const [key, { row }] of rows) {
      if (names.has(key)) continue;
      row.remove();
      rows.delete(key);
    }
    let position = list.firstChild;
    for (const server of servers) {
      const item = rows.get(server.name) ?? createRow(server);
      rows.set(server.name, item);
      item.update(server);
      if (item.row !== position) list.insertBefore(item.row, position);
      position = item.row.nextSibling;
    }
    list.hidden = !servers.length;
  }

  async function request(body: McpRequest) {
    if (fields.disabled) return;
    const focused = section.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    fields.disabled = true;
    retry.hidden = true;
    status.removeAttribute('data-error');
    status.textContent = body.action === 'list' ? 'Loading servers…' : body.action === 'test' ? `Testing ${body.name}…` : 'Saving…';
    try {
      const response = await fetch(`/api/mcp/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result: McpResult = await response.json();
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('MCP request failed');
      if ('servers' in result) {
        render(result.servers);
        fields.hidden = false;
        if (body.action === 'set' || (body.action === 'remove' && name.readOnly && name.value === body.name)) edit();
        status.textContent = body.action === 'list' ? '' : body.action === 'set' ? 'Server saved' : 'Server removed';
        if (body.action !== 'list') tools.hidden = true;
      } else if (body.action === 'test') {
        tools.replaceChildren(...result.tools.map(tool => {
          const item = document.createElement('li');
          item.textContent = tool;
          return item;
        }));
        tools.hidden = !result.tools.length;
        status.textContent = result.tools.length ? `Connected to ${body.name}` : `Connected to ${body.name}. No tools available`;
      }
    } catch (error) {
      status.setAttribute('data-error', '');
      status.textContent = (error as Error).message;
      if (body.action === 'test') tools.hidden = true;
      retry.hidden = body.action !== 'list';
    } finally {
      fields.disabled = false;
      if (focused?.isConnected && document.activeElement === document.body) focused.focus({ preventScroll: true });
    }
  }

  cancel.addEventListener('click', () => { edit(); name.focus(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (rows.has(name.value) && !name.readOnly) {
      status.setAttribute('data-error', '');
      status.textContent = 'Use a new name or edit the saved server';
      return;
    }
    const value = token.value || (clear.checked ? null : undefined);
    token.value = '';
    void request({ action: 'set', name: name.value, url: url.value, token: value });
  });
  const load = () => void request({ action: 'list' });
  retry.addEventListener('click', load);
  load();
}
