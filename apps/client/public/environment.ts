import type { EnvironmentRequest, EnvironmentResult } from '../../../packages/protocol/media.ts';

const editors = new WeakMap<HTMLElement, string>();

export function setupEnvironment(section: HTMLElement, id: string) {
  if (editors.get(section) === id) return;
  editors.set(section, id);
  section.innerHTML = `
    <h3>Environment variables</h3>
    <p class="environment-warning">Anyone with access to this agent can expose these values. Use <code>EXA_API_KEY</code> to enable web search</p>
    <fieldset class="environment-fields" hidden>
      <ul class="environment-list" aria-label="Saved variable names" hidden></ul>
      <form class="environment-form" method="post" autocomplete="off">
        <label>Name<input type="text" required maxlength="128" pattern="[A-Za-z_][A-Za-z0-9_]*" autocapitalize="none" spellcheck="false"></label>
        <label>Value<input type="password" required autocomplete="new-password" spellcheck="false"></label>
        <button class="secondary" type="submit">Add variable</button>
      </form>
    </fieldset>
    <p class="save-status" role="status"></p>
    <button class="secondary environment-retry" type="button" hidden>Reload variables</button>`;

  const fields = section.querySelector('fieldset')!;
  const list = section.querySelector('ul')!;
  const form = section.querySelector('form')!;
  const name = form.querySelector<HTMLInputElement>('input[type="text"]')!;
  const password = form.querySelector<HTMLInputElement>('input[type="password"]')!;
  const save = form.querySelector('button')!;
  const status = section.querySelector('.save-status')!;
  const retry = section.querySelector<HTMLButtonElement>('.environment-retry')!;
  let names: string[] = [];

  function action(label: string, key: string, onClick: () => void) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = label;
    button.setAttribute('aria-label', `${label} ${key}`);
    button.addEventListener('click', onClick);
    return button;
  }

  function updateSave() {
    save.textContent = names.includes(name.value) ? 'Replace value' : 'Add variable';
  }

  function render() {
    list.replaceChildren(...names.map(key => {
      const row = document.createElement('li');
      const label = document.createElement('code');
      const actions = document.createElement('span');
      label.textContent = key;
      actions.append(action('Replace', key, () => {
        name.value = key;
        password.value = '';
        updateSave();
        password.focus();
      }), action('Remove', key, () => void request({ action: 'remove', name: key }, 'Variable removed')));
      row.append(label, actions);
      return row;
    }));
    list.hidden = !names.length;
    updateSave();
  }

  async function request(body: EnvironmentRequest, success = '') {
    fields.disabled = true;
    retry.hidden = true;
    status.removeAttribute('data-error');
    status.textContent = body.action === 'list' ? 'Loading variables…' : 'Saving…';
    try {
      const response = await fetch(`/api/environment/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const result: EnvironmentResult = await response.json();
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('Could not update environment variables');
      names = result.names.sort();
      if (body.action === 'set') form.reset();
      render();
      fields.hidden = false;
      status.textContent = success;
    } catch (error) {
      status.setAttribute('data-error', '');
      status.textContent = (error as Error).message;
      retry.hidden = false;
    } finally {
      fields.disabled = false;
    }
  }

  name.addEventListener('input', updateSave);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = password.value;
    password.value = '';
    void request({ action: 'set', name: name.value, value }, 'Variable saved');
  });
  const load = () => void request({ action: 'list' });
  retry.addEventListener('click', load);
  load();
}
