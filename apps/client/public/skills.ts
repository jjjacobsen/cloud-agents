import type { Skill, SkillRequest, SkillResult } from '../../../packages/protocol/skills.ts';

type SkillFile = { path: string; file: File };

const editors = new WeakMap<HTMLElement, string>();

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function* directoryFiles(directory: FileSystemDirectoryEntry, prefix = ''): AsyncGenerator<SkillFile> {
  const reader = directory.createReader();
  while (true) {
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!entries.length) return;
    for (const entry of entries) {
      const path = prefix + entry.name;
      if (entry.isDirectory) {
        yield* directoryFiles(entry as FileSystemDirectoryEntry, `${path}/`);
      } else {
        const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
        yield { path, file };
      }
    }
  }
}

async function install(files: Iterable<SkillFile> | AsyncIterable<SkillFile>): Promise<SkillRequest> {
  const selected: SkillFile[] = [];
  let size = 0;
  for await (const entry of files) {
    selected.push(entry);
    size += entry.file.size;
    if (selected.length > 200 || size > 4 * 1024 * 1024) throw new Error('Use up to 200 files and 4 MiB total');
  }
  if (!selected.some(({ path }) => path === 'SKILL.md')) throw new Error('Select SKILL.md or a folder with SKILL.md at its root');
  return { action: 'install', files: await Promise.all(selected.map(async ({ path, file }) => ({ path, data: await encode(file) }))) };
}

export function setupSkills(section: HTMLElement, id: string) {
  if (editors.get(section) === id) return;
  editors.set(section, id);
  section.classList.add('skills-settings');
  section.innerHTML = `
    <h3>Skills</h3>
    <p class="skills-warning">Install only trusted skills. They can use the agent’s tools and credentials</p>
    <fieldset class="skills-fields">
      <ul class="skills-list" aria-label="Installed skills" hidden></ul>
      <div class="skills-actions">
        <button class="secondary" type="button">Upload folder</button>
        <button class="secondary" type="button">Upload SKILL.md</button>
        <input type="file" webkitdirectory hidden>
        <input type="file" accept=".md" hidden>
      </div>
      <form class="skills-github" method="post">
        <label>Public GitHub URL<input type="url" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
        <button class="secondary" type="submit">Install from GitHub</button>
      </form>
    </fieldset>
    <p class="save-status" role="status"></p>
    <button class="secondary skills-retry" type="button" hidden>Reload skills</button>`;

  const fields = section.querySelector('fieldset')!;
  const list = section.querySelector('ul')!;
  const form = section.querySelector('form')!;
  const url = form.querySelector('input')!;
  const status = section.querySelector('.save-status')!;
  const retry = section.querySelector<HTMLButtonElement>('.skills-retry')!;
  const pickers = fields.querySelectorAll<HTMLInputElement>('input[type="file"]');

  function render(skills: Skill[]) {
    list.replaceChildren(...skills.map(skill => {
      const row = document.createElement('li');
      const detail = document.createElement('div');
      const name = document.createElement('code');
      const description = document.createElement('p');
      const remove = document.createElement('button');
      name.textContent = `/${skill.name}`;
      description.textContent = skill.description;
      remove.type = 'button';
      remove.className = 'secondary skills-remove';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove ${skill.name}`);
      remove.addEventListener('click', () => void request({ action: 'remove', name: skill.name }));
      detail.append(name, description);
      row.append(detail, remove);
      return row;
    }));
    list.hidden = !skills.length;
  }

  async function request(body: SkillRequest | Promise<SkillRequest>) {
    fields.disabled = true;
    retry.hidden = true;
    status.removeAttribute('data-error');
    const action = body instanceof Promise ? 'install' : body.action;
    status.textContent = action === 'list' ? 'Loading skills…' : 'Updating skills…';
    try {
      const data = await body;
      const response = await fetch(`/api/skills/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const result: SkillResult = await response.json();
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('Could not update skills');
      if (action === 'github') form.reset();
      render(result.skills);
      status.textContent = action === 'list'
        ? (result.skills.length ? '' : 'No skills installed')
        : action === 'remove' ? 'Skill removed' : 'Skill installed';
    } catch (error) {
      status.setAttribute('data-error', '');
      status.textContent = (error as Error).message;
      retry.hidden = action !== 'list';
    } finally {
      fields.disabled = false;
    }
  }

  fields.querySelectorAll<HTMLButtonElement>('.skills-actions button').forEach((button, index) => {
    const picker = pickers[index];
    button.addEventListener('click', () => picker.click());
    picker.addEventListener('change', () => {
      const files = Array.from(picker.files!, file => ({
        path: file.webkitRelativePath.slice(file.webkitRelativePath.indexOf('/') + 1) || file.name,
        file,
      }));
      picker.value = '';
      if (files.length) void request(install(files));
    });
  });
  fields.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = fields.disabled ? 'none' : 'copy';
    fields.toggleAttribute('data-dragging', !fields.disabled);
  });
  fields.addEventListener('dragleave', event => {
    if (!fields.contains(event.relatedTarget as Node | null)) fields.removeAttribute('data-dragging');
  });
  fields.addEventListener('drop', event => {
    const transfer = event.dataTransfer!;
    if (!transfer.types.includes('Files')) return;
    event.preventDefault();
    fields.removeAttribute('data-dragging');
    if (fields.disabled) return;
    const items = Array.from(transfer.items).filter(item => item.kind === 'file');
    const entry = items.length === 1 ? items[0].webkitGetAsEntry?.() : null;
    if (entry?.isDirectory) return void request(install(directoryFiles(entry as FileSystemDirectoryEntry)));
    const files = Array.from(transfer.files, file => ({ path: file.name, file }));
    if (files.length === 1 && files[0].path === 'SKILL.md') return void request(install(files));
    status.setAttribute('data-error', '');
    status.textContent = 'Drop one skill folder or SKILL.md';
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    void request({ action: 'github', url: url.value.trim() });
  });
  const load = () => void request({ action: 'list' });
  retry.addEventListener('click', load);
  load();
}

let nextMenu = 0;

export function setupCommands(prompt: HTMLTextAreaElement, skills: () => Skill[]): () => void {
  const menu = document.createElement('div');
  menu.id = `slash-commands-${++nextMenu}`;
  menu.className = 'slash-commands';
  menu.hidden = true;
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', 'Slash commands');
  prompt.setAttribute('aria-autocomplete', 'list');
  prompt.setAttribute('aria-controls', menu.id);
  prompt.after(menu);

  let active = 0;
  let dismissed: string | undefined;
  let matches: Pick<Skill, 'name' | 'description'>[] = [];

  function close() {
    menu.hidden = true;
    prompt.removeAttribute('aria-activedescendant');
  }

  function choose(name: string) {
    close();
    prompt.focus({ preventScroll: true });
    prompt.setRangeText(`/${name} `, 0, prompt.value.length, 'end');
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function highlight(index: number) {
    menu.children[active]?.setAttribute('aria-selected', 'false');
    active = index;
    const option = menu.children[active];
    option.setAttribute('aria-selected', 'true');
    prompt.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function refresh() {
    const value = prompt.value;
    if (document.activeElement !== prompt || prompt.disabled || dismissed === value || !value.startsWith('/') || /\s/.test(value)) return close();
    const query = value.slice(1).toLowerCase();
    const commands = [{ name: 'commit', description: 'Commit changes' }, ...skills().filter(skill => skill.name !== 'commit')];
    matches = commands.filter(command => command.name.toLowerCase().startsWith(query));
    if (!matches.length) return close();
    menu.replaceChildren(...matches.map(({ name, description }, index) => {
      const option = document.createElement('div');
      const label = document.createElement('code');
      const detail = document.createElement('span');
      option.id = `${menu.id}-${index}`;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      label.textContent = `/${name}`;
      detail.textContent = description;
      option.append(label, detail);
      option.addEventListener('click', () => choose(name));
      return option;
    }));
    menu.hidden = false;
    highlight(Math.max(0, matches.findIndex(command => value === `/${command.name}`)));
  }

  menu.addEventListener('pointerdown', event => event.preventDefault());
  prompt.addEventListener('focus', refresh);
  prompt.addEventListener('blur', close);
  prompt.addEventListener('input', () => {
    dismissed = undefined;
    refresh();
  });
  prompt.addEventListener('keydown', event => {
    if (menu.hidden || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const { key } = event;
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(key)) return;
    const { name } = matches[active];
    if (key === 'Enter' && prompt.value === `/${name}`) return close();
    event.preventDefault();
    event.stopImmediatePropagation();
    if (key === 'Escape') {
      dismissed = prompt.value;
      close();
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      highlight((active + (key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length);
    } else choose(name);
  }, { capture: true });
  refresh();
  return refresh;
}
