type LinkedDevice = { id: string; name: string };
type People = { self: string; devices: LinkedDevice[] };
type Code = { code: string; expires: number };

let view: { refresh: () => void; clear: () => void } | undefined;

export function clearPeople() {
  view?.clear();
  view = undefined;
}

export function setupPeople() {
  if (view) return view.refresh();
  const root = document.querySelector<HTMLElement>('#people')!;
  root.classList.add('settings-card');
  root.innerHTML = `
    <h3>Connection access</h3>
    <ul aria-label="Devices with connection access"></ul>
    <details>
      <summary>Link a paired device</summary>
      <p>Create a code on a device with your connections. Enter it on another paired device with the same role and sign-in email within 5 minutes to share connection access. Agent access does not change</p>
      <div class="people-fields">
        <button type="button" class="secondary" data-issue>Create code</button>
        <input type="text" data-code readonly aria-label="New link code" disabled>
        <button type="button" class="secondary" data-copy-code disabled aria-label="Copy link code">Copy</button>
      </div>
      <form method="post" class="people-fields">
        <input name="code" placeholder="Enter link code" aria-label="Enter link code" required autocomplete="off" autocapitalize="none" spellcheck="false">
        <button type="submit">Link this device</button>
      </form>
    </details>
    <p class="save-status people-status" role="status"></p>`;

  const list = root.querySelector('ul')!;
  const summary = root.querySelector('summary')!;
  const issue = root.querySelector<HTMLButtonElement>('[data-issue]')!;
  const code = root.querySelector<HTMLInputElement>('[data-code]')!;
  const copy = root.querySelector<HTMLButtonElement>('[data-copy-code]')!;
  const form = root.querySelector('form')!;
  const input = form.querySelector('input')!;
  const status = root.querySelector('.people-status')!;
  const rows = new Map<string, HTMLLIElement>();
  const controller = new AbortController();
  const { signal } = controller;
  let busy = false;
  let expiry = 0;

  function message(text: string, failed = false) {
    status.toggleAttribute('data-error', failed);
    status.textContent = text;
  }

  function showCode(value = '', expires = 0) {
    clearTimeout(expiry);
    code.value = value;
    code.disabled = copy.disabled = !value;
    if (value) expiry = window.setTimeout(() => showCode(), expires - Date.now());
  }

  function render(data: People) {
    const ids = new Set(data.devices.map(entry => entry.id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      if (row.contains(document.activeElement)) summary.focus({ preventScroll: true });
      row.remove();
      rows.delete(id);
    }
    for (const entry of data.devices) {
      const self = entry.id === data.self;
      const text = self ? `${entry.name} (this device)` : entry.name;
      const revokeLabel = `Revoke connection access for ${entry.name}`;
      const current = rows.get(entry.id);
      if (current) {
        const name = current.querySelector('span')!;
        if (name.textContent !== text) name.textContent = text;
        current.querySelector('button')?.setAttribute('aria-label', revokeLabel);
        continue;
      }
      const row = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = text;
      row.append(name);
      if (!self) {
        const revoke = document.createElement('button');
        revoke.type = 'button';
        revoke.className = 'secondary';
        revoke.textContent = 'Revoke link';
        revoke.setAttribute('aria-label', revokeLabel);
        revoke.addEventListener('click', () => {
          if (busy || !confirm(`Remove access to your connections on ${name.textContent}? Agent access will not change`)) return;
          void request<People>({ action: 'revoke', id: entry.id }, result => {
            render(result);
            showCode();
            message('Connection access revoked');
          });
        });
        row.append(revoke);
      }
      rows.set(entry.id, row);
      list.append(row);
    }
  }

  async function request<T>(body: object | undefined, done: (data: T) => void) {
    if (busy) return;
    busy = true;
    for (const button of root.querySelectorAll('button')) button.ariaDisabled = 'true';
    try {
      const response = await fetch('/api/people', {
        redirect: 'manual',
        signal,
        ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      if (response.type === 'opaqueredirect') throw new Error('Sign in to Cloudflare again');
      if (!response.headers.get('content-type')?.startsWith('application/json')) throw new Error('Could not update connection access');
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      if (!signal.aborted) done(data);
    } catch (error) {
      if (!signal.aborted) message((error as Error).message, true);
    } finally {
      busy = false;
      if (!signal.aborted) for (const button of root.querySelectorAll('button')) button.removeAttribute('aria-disabled');
    }
  }

  issue.addEventListener('click', () => {
    void request<Code>({ action: 'issue' }, result => {
      showCode(result.code, result.expires);
      message('');
    });
  });
  copy.addEventListener('click', async () => {
    if (busy || !code.value) return;
    try {
      await navigator.clipboard.writeText(code.value);
      if (!signal.aborted) message('Code copied');
    } catch {
      code.select();
    }
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const submitted = input.value;
    void request<People>({ action: 'link', code: submitted.trim() }, result => {
      render(result);
      showCode();
      if (input.value === submitted) input.value = '';
      message('Device linked');
      root.dispatchEvent(new Event('peoplechange', { bubbles: true }));
    });
  });

  view = {
    refresh: () => { void request<People>(undefined, render); },
    clear: () => {
      controller.abort();
      clearTimeout(expiry);
      root.replaceChildren();
    },
  };
  view.refresh();
}
