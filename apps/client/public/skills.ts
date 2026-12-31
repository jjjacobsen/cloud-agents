import type { Skill, SkillRequest, SkillResult } from '../../../packages/protocol/skills.ts';
import { enhanceSelect, refreshSelect } from './controls.ts';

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
        <label>Public GitHub URL<input type="url" required maxlength="4095" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
        <button class="secondary" type="submit">Install snapshot</button>
      </form>
      <details class="skills-link">
        <summary>Link repository skill</summary>
        <form method="post">
          <label>Repository<select disabled data-select-search><option value="" selected disabled hidden>Select a repository</option></select></label>
          <label>Folder (blank for repository root)<input maxlength="4095" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
          <button class="secondary skills-link-save" type="submit" disabled>Link skill</button>
          <button class="secondary skills-link-cancel" type="button" hidden>Cancel conversion</button>
        </form>
      </details>
    </fieldset>
    <div class="skills-footer">
      <p class="save-status" role="status"></p>
      <button class="secondary skills-reload" type="button">Reload skills</button>
    </div>`;

  const fields = section.querySelector('fieldset')!;
  const list = section.querySelector('ul')!;
  const github = section.querySelector<HTMLFormElement>('.skills-github')!;
  const url = github.querySelector('input')!;
  const link = section.querySelector<HTMLDetailsElement>('.skills-link')!;
  const linkForm = link.querySelector('form')!;
  const repo = linkForm.querySelector('select')!;
  const folder = linkForm.querySelector('input')!;
  const linkSave = linkForm.querySelector<HTMLButtonElement>('.skills-link-save')!;
  const cancel = linkForm.querySelector<HTMLButtonElement>('.skills-link-cancel')!;
  const status = section.querySelector('.save-status')!;
  const reload = section.querySelector<HTMLButtonElement>('.skills-reload')!;
  const pickers = fields.querySelectorAll<HTMLInputElement>('input[type="file"]');
  const primary = ':';
  let busy = false;
  let converting: Skill | undefined;
  const rows = new Map<string, ReturnType<typeof createRow>>();
  enhanceSelect(repo);
  repo.addEventListener('change', () => { linkSave.disabled = !repo.value; });

  function setConversion(skill?: Skill) {
    converting = skill;
    linkSave.textContent = skill ? `Convert /${skill.name}` : 'Link skill';
    cancel.hidden = !skill;
    if (skill) {
      link.open = true;
      (repo.disabled ? folder : linkForm.querySelector<HTMLButtonElement>('.select-trigger')!).focus();
    }
  }

  function button(label: string, click: () => void) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = label;
    button.addEventListener('click', () => { if (!busy) click(); });
    return button;
  }

  function createRow(skill: Skill) {
    const row = document.createElement('li');
    const detail = document.createElement('div');
    const name = document.createElement('code');
    const kind = document.createElement('span');
    kind.className = 'skills-kind';
    const description = document.createElement('p');
    const path = document.createElement('p');
    const origin = document.createElement('a');
    origin.target = '_blank';
    origin.rel = 'noreferrer';
    const preserved = document.createElement('p');
    const problem = document.createElement('p');
    problem.className = 'error';
    const actions = document.createElement('div');
    actions.className = 'skills-row-actions';
    const update = button('Update', () => {
      if (skill.type === 'snapshot' && confirm(`Replace /${skill.name} with the current GitHub snapshot? This replaces local edits to the copy.`)) {
        void request({ action: 'update', name: skill.id });
      }
    });
    const convert = button('Convert to linked', () => setConversion(skill));
    const remove = button('Remove', () => {
      if (skill.type === 'linked') void request({ action: 'unlink', name: skill.id });
      else if (confirm(`Remove /${skill.name} and its files from the VM?`)) void request({ action: 'remove', name: skill.id });
    });
    remove.classList.add('skills-remove');
    detail.append(name, kind, description, path, origin, preserved, problem);
    actions.append(update, convert, remove);
    row.append(detail, actions);
    return { row, update(next: Skill) {
      skill = next;
      name.textContent = `/${skill.name}`;
      kind.textContent = { local: 'Local', snapshot: 'GitHub snapshot', linked: 'Linked' }[skill.type];
      description.textContent = skill.description;
      path.textContent = skill.path;
      origin.hidden = skill.type !== 'snapshot';
      if (skill.type === 'snapshot') origin.href = origin.textContent = skill.url;
      preserved.textContent = skill.type === 'linked' && skill.preservedPath ? `Previous copy: ${skill.preservedPath}` : '';
      problem.textContent = skill.problem ?? '';
      update.hidden = skill.type !== 'snapshot';
      convert.hidden = skill.type === 'linked';
      const label = skill.type === 'linked' ? 'Unlink' : 'Remove';
      remove.textContent = label;
      remove.setAttribute('aria-label', `${label} ${skill.name}`);
      update.setAttribute('aria-label', `Update ${skill.name}`);
      convert.setAttribute('aria-label', `Convert ${skill.name} to linked`);
    } };
  }

  function render({ skills, repositories }: Exclude<SkillResult, { error: string }>) {
    const ids = new Set(skills.map(skill => skill.id));
    for (const [key, { row }] of rows) {
      if (ids.has(key)) continue;
      if (row.contains(document.activeElement)) reload.focus({ preventScroll: true });
      row.remove();
      rows.delete(key);
    }
    let position = list.firstChild;
    for (const skill of skills) {
      const item = rows.get(skill.id) ?? createRow(skill);
      rows.set(skill.id, item);
      item.update(skill);
      if (item.row !== position) list.insertBefore(item.row, position);
      position = item.row.nextSibling;
    }
    list.hidden = !skills.length;
    const choices = [...(repositories.primary ? [primary] : []), ...repositories.additional];
    const previous = Array.from(repo.options).slice(1).map(option => option.value);
    const placeholder = choices.length ? 'Select a repository' : 'No repositories found';
    if (repo.options[0].textContent !== placeholder || previous.length !== choices.length || previous.some((value, i) => value !== choices[i])) {
      const selected = repo.value;
      repo.options[0].textContent = placeholder;
      repo.replaceChildren(repo.options[0], ...choices.map(value => new Option(value === primary ? 'Primary workspace' : value, value)));
      repo.value = choices.includes(selected) ? selected : '';
      repo.disabled = !choices.length;
      linkSave.disabled = !repo.value;
      refreshSelect(repo);
    }
  }

  async function request(body: SkillRequest | (() => Promise<SkillRequest>)) {
    if (busy) return;
    busy = true;
    section.setAttribute('data-saving', '');
    status.removeAttribute('data-error');
    const action = typeof body === 'function' ? 'install' : body.action;
    status.textContent = action === 'list' ? 'Loading skills…' : 'Updating skills…';
    try {
      const data = typeof body === 'function' ? await body() : body;
      const response = await fetch(`/api/skills/${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const result: SkillResult = await response.json();
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('Could not update skills');
      if (data.action === 'github' && url.value.trim() === data.url) github.reset();
      if (data.action === 'link') {
        if (repo.value === (data.location.repository ?? primary) && folder.value.trim() === data.location.path) {
          linkForm.reset();
          linkSave.disabled = true;
          refreshSelect(repo);
        }
        if (converting?.id === data.name) setConversion();
      } else if (data.action === 'remove' && converting?.id === data.name) setConversion();
      render(result);
      const message = {
        list: result.skills.length ? '' : 'No skills installed', install: 'Local skill installed', github: 'Snapshot installed',
        link: 'Repository skill linked', update: 'Snapshot updated', remove: 'Skill removed', unlink: 'Repository skill unlinked',
      }[action];
      status.textContent = result.preservedPath ? `${message}. Previous copy: ${result.preservedPath}` : message;
    } catch (error) {
      status.setAttribute('data-error', '');
      status.textContent = (error as Error).message;
    } finally {
      busy = false;
      section.removeAttribute('data-saving');
    }
  }

  fields.querySelectorAll<HTMLButtonElement>('.skills-actions button').forEach((button, index) => {
    const picker = pickers[index];
    button.addEventListener('click', () => { if (!busy) picker.click(); });
    picker.addEventListener('change', () => {
      const files = Array.from(picker.files!, file => ({
        path: file.webkitRelativePath.slice(file.webkitRelativePath.indexOf('/') + 1) || file.name,
        file,
      }));
      picker.value = '';
      if (files.length) void request(() => install(files));
    });
  });
  fields.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
    fields.toggleAttribute('data-dragging', !busy);
  });
  fields.addEventListener('dragleave', event => {
    if (!fields.contains(event.relatedTarget as Node | null)) fields.removeAttribute('data-dragging');
  });
  fields.addEventListener('drop', event => {
    const transfer = event.dataTransfer!;
    if (!transfer.types.includes('Files')) return;
    event.preventDefault();
    fields.removeAttribute('data-dragging');
    if (busy) return;
    const items = Array.from(transfer.items).filter(item => item.kind === 'file');
    const entry = items.length === 1 ? items[0].webkitGetAsEntry?.() : null;
    if (entry?.isDirectory) return void request(() => install(directoryFiles(entry as FileSystemDirectoryEntry)));
    const files = Array.from(transfer.files, file => ({ path: file.name, file }));
    if (files.length === 1 && files[0].path === 'SKILL.md') return void request(() => install(files));
    status.setAttribute('data-error', '');
    status.textContent = 'Drop one skill folder or SKILL.md';
  });
  github.addEventListener('submit', event => {
    event.preventDefault();
    void request({ action: 'github', url: url.value.trim() });
  });
  linkForm.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !repo.value) return;
    if (converting && !confirm(`Link /${converting.name} to this repository folder and keep the previous copy in the VM?`)) return;
    void request({ action: 'link', name: converting?.id, location: { repository: repo.value === primary ? null : repo.value, path: folder.value.trim() } });
  });
  cancel.addEventListener('click', () => {
    if (busy) return;
    setConversion();
    linkSave.focus();
  });
  const load = () => void request({ action: 'list' });
  reload.addEventListener('click', load);
  load();
}
