import type { Agent } from '../../../packages/protocol/index.ts';
import { enhanceSelect } from './controls.ts';

type Group = { id: string; name: string; collapsed: boolean; agents: string[] };
type Item = Group | string;
type SavedLayout = Item[] | { groups: Group[]; ungrouped: string[] };
type ListState = 'connecting' | 'reconnecting';

const statusLabels = { idle: 'Idle', running: 'Running', finished: 'Finished', error: 'Error', offline: 'Offline', connecting: 'Connecting', reconnecting: 'Reconnecting' };

function button(text: string, label?: string) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'sidebar-action';
  element.textContent = text;
  if (label) {
    element.setAttribute('aria-label', label);
    element.title = label;
  }
  return element;
}

function insert<T>(items: T[], item: T, target?: T, after = false) {
  const index = target === undefined ? -1 : items.indexOf(target);
  items.splice(index === -1 ? items.length : index + Number(after), 0, item);
}

export function setupSidebar(agentPath: (agent: Agent) => string) {
  const nav = document.querySelector<HTMLElement>('#agents')!;
  const navLinks = document.querySelector<HTMLElement>('#agent-links')!;
  const template = document.querySelector<HTMLTemplateElement>('#agent-link')!;
  const mobileTrigger = document.querySelector<HTMLButtonElement>('#mobile-agents')!;
  const mobileLabel = mobileTrigger.querySelector('span')!;
  const mobileStatus = document.querySelector<HTMLElement>('#mobile-status')!;
  const search = document.querySelector<HTMLInputElement>('#agent-search')!;
  const noMatches = document.querySelector<HTMLElement>('#agent-search-empty')!;
  const edit = document.querySelector<HTMLButtonElement>('#edit-sidebar')!;
  const dialog = document.querySelector<HTMLDialogElement>('#sidebar-organizer')!;
  const done = document.querySelector<HTMLButtonElement>('#sidebar-done')!;
  const create = document.querySelector<HTMLButtonElement>('#sidebar-new-group')!;
  const form = document.querySelector<HTMLFormElement>('#sidebar-group-form')!;
  const nameInput = form.querySelector('input')!;
  const editor = document.querySelector<HTMLElement>('#sidebar-editor')!;
  const status = document.querySelector<HTMLElement>('#sidebar-status')!;
  const mobile = matchMedia('(max-width: 620px)');
  const links = new Map<string, HTMLAnchorElement>();
  let agents = new Map<string, Agent>();
  let key = '';
  let layout: Item[] = [];
  let renaming: Group | undefined;
  let formTrigger: HTMLButtonElement;

  function groups() { return layout.filter((item): item is Group => typeof item !== 'string'); }
  function group(id: string) { return layout.find((item): item is Group => typeof item !== 'string' && item.id === id)!; }

  function topLevel() {
    const assigned = new Set(layout.flatMap(item => typeof item === 'string' ? [item] : item.agents));
    return [...layout, ...Array.from(agents.keys()).filter(id => !assigned.has(id))];
  }

  function visibleTopLevel() {
    return topLevel().filter(item => typeof item !== 'string' || agents.has(item));
  }

  function save(message = '') {
    try {
      localStorage.setItem(key, JSON.stringify(layout));
    } catch {
      message = 'Cannot save agent groups in this browser';
    }
    status.textContent = message;
  }

  function fitSearch() {
    search.hidden = !mobile.matches && !search.value && navLinks.offsetHeight <= nav.clientHeight;
  }

  const resize = new ResizeObserver(fitSearch);
  resize.observe(nav);
  resize.observe(navLinks);

  function filterNavigation() {
    const query = search.value.trim().toLowerCase();
    let count = 0;
    for (const [id, link] of links) {
      link.hidden = Boolean(query) && !agents.get(id)!.name.toLowerCase().includes(query);
      if (!link.hidden) count++;
    }
    for (const element of navLinks.querySelectorAll<HTMLElement>('.agent-group')) {
      const info = group(element.dataset.group!);
      const toggle = element.querySelector('button')!;
      const children = element.querySelector<HTMLElement>('.agent-group-links')!;
      const expanded = Boolean(query) || !info.collapsed;
      element.hidden = Boolean(query) && !children.querySelector('a:not([hidden])');
      toggle.disabled = Boolean(query);
      toggle.setAttribute('aria-expanded', String(expanded));
      children.hidden = !expanded;
    }
    noMatches.hidden = !query || count > 0;
    fitSearch();
  }
  search.addEventListener('input', filterNavigation);

  function closePicker() {
    if (nav.matches(':popover-open')) nav.hidePopover();
    search.value = '';
    filterNavigation();
  }

  function fitPicker() {
    closePicker();
    if (mobile.matches) {
      nav.setAttribute('popover', 'auto');
      search.after(edit);
    } else {
      nav.removeAttribute('popover');
      mobileTrigger.after(edit);
    }
    fitSearch();
  }
  mobile.addEventListener('change', fitPicker);
  fitPicker();
  nav.addEventListener('toggle', () => {
    const open = nav.matches(':popover-open');
    mobileTrigger.setAttribute('aria-expanded', String(open));
    if (!open) closePicker();
  });

  function renderNavigation() {
    const active = document.activeElement;
    const activeGroup = active?.parentElement?.dataset.group;
    let focus: HTMLElement | undefined;
    for (const id of links.keys()) if (!agents.has(id)) links.delete(id);
    const agentLink = (id: string) => {
      let link = links.get(id);
      if (!link) {
        link = template.content.firstElementChild!.cloneNode(true) as HTMLAnchorElement;
        links.set(id, link);
      }
      if (link === active) focus = link;
      return link;
    };
    navLinks.replaceChildren(...visibleTopLevel().map(entry => {
      if (typeof entry === 'string') return agentLink(entry);
      const section = document.createElement('div');
      section.className = 'agent-group';
      section.dataset.group = entry.id;
      const toggle = button('');
      toggle.classList.add('agent-group-toggle');
      toggle.title = entry.name;
      const label = document.createElement('span');
      label.className = 'rail-label';
      label.textContent = entry.name;
      toggle.append(label);
      const list = document.createElement('div');
      list.className = 'agent-group-links';
      list.id = `agent-group-${entry.id}`;
      list.append(...entry.agents.filter(id => agents.has(id)).map(agentLink));
      toggle.setAttribute('aria-controls', list.id);
      toggle.addEventListener('click', () => {
        entry.collapsed = !entry.collapsed;
        save();
        filterNavigation();
      });
      if (activeGroup === entry.id) focus = toggle;
      section.append(toggle, list);
      return section;
    }));
    filterNavigation();
    focus?.focus({ preventScroll: true });
  }

  function updateLabels(selected: string | undefined, state?: ListState) {
    for (const [id, link] of links) {
      const agent = agents.get(id)!;
      const current = state ?? agent.status;
      link.href = agentPath(agent);
      link.title = agent.name;
      link.setAttribute('aria-label', `${agent.name}: ${statusLabels[current]}`);
      link.setAttribute('aria-current', String(id === selected));
      link.querySelector('.avatar')!.textContent = agent.name.charAt(0).toUpperCase();
      link.querySelector('strong')!.textContent = agent.name;
      link.querySelector('.agent-status')!.textContent = statusLabels[current];
      link.querySelector<HTMLElement>('.dot')!.dataset.state = current;
    }
    const current = selected && agents.get(selected);
    mobileLabel.textContent = current ? current.name : 'Agents';
    mobileStatus.dataset.state = current ? state ?? current.status : '';
    mobileTrigger.setAttribute('aria-label', current ? `Agents: ${current.name}, ${statusLabels[state ?? current.status]}` : 'Agents');
  }

  function showForm(trigger: HTMLButtonElement, entry?: Group) {
    formTrigger = trigger;
    renaming = entry;
    nameInput.value = entry?.name ?? '';
    nameInput.setCustomValidity('');
    form.hidden = false;
    nameInput.select();
    nameInput.focus();
  }

  function hideForm() {
    form.hidden = true;
    renaming = undefined;
  }

  nameInput.addEventListener('input', () => nameInput.setCustomValidity(''));
  create.addEventListener('click', () => showForm(create));
  form.querySelector('button[type=button]')!.addEventListener('click', () => {
    hideForm();
    (formTrigger.isConnected ? formTrigger : create).focus();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    const name = nameInput.value.trim();
    const normalized = name.toLowerCase();
    if (!name || normalized === 'ungrouped' || groups().some(entry => entry !== renaming && entry.name.toLowerCase() === normalized)) {
      nameInput.setCustomValidity(!name ? 'Enter a group name' : 'Use a different group name');
      nameInput.reportValidity();
      return;
    }
    const entry = renaming ?? { id: crypto.randomUUID(), name, collapsed: false, agents: [] };
    const action = renaming ? 'Renamed' : 'Created';
    if (!renaming) {
      const lastGroup = groups().at(-1);
      layout.splice(lastGroup ? layout.indexOf(lastGroup) + 1 : 0, 0, entry);
    }
    entry.name = name;
    hideForm();
    commit(`${action} group ${name}`, `rename:${entry.id}`);
  });

  function commit(message: string, focus?: string) {
    save(message);
    renderNavigation();
    renderEditor(focus);
  }

  function move(item: Item, from?: Group, to?: Group, target?: Item, after = false) {
    if (item === target) return;
    layout = topLevel();
    const source = from?.agents ?? layout;
    source.splice(source.indexOf(item), 1);
    const destination = to?.agents ?? layout;
    insert(destination, item, target, after);
    const visible = to ? to.agents.filter(id => agents.has(id)) : visibleTopLevel();
    const name = typeof item === 'string' ? agents.get(item)!.name : item.name;
    const location = to ? `in ${to.name}` : 'in the sidebar';
    commit(`${name} ${location}, ${visible.indexOf(item) + 1} of ${visible.length}`);
  }

  function row(title: string) {
    const element = document.createElement('div');
    const grip = document.createElement('span');
    grip.className = 'sidebar-drag';
    grip.textContent = '⠿';
    grip.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'sidebar-row-name';
    name.textContent = title;
    element.className = 'sidebar-edit-row';
    element.append(grip, name);
    return element;
  }

  function directions<T extends Item>(element: HTMLElement, item: T, items: T[], title: string, reorder: (target: T, after: boolean) => void) {
    const index = items.indexOf(item);
    const id = typeof item === 'string' ? `agent:${item}` : `group:${item.id}`;
    for (const delta of [-1, 1]) {
      const up = delta < 0;
      const label = up ? 'up' : 'down';
      const control = button(up ? '↑' : '↓', `Move ${title} ${label}`);
      control.dataset.focus = `${label}:${id}`;
      control.disabled = !items[index + delta];
      control.addEventListener('click', () => reorder(items[index + delta], !up));
      element.append(control);
    }
  }

  function closeGroupPicker() {
    editor.querySelector<HTMLElement>('.select-popup:popover-open')?.hidePopover();
  }

  function renderEditor(focus?: string) {
    const active = document.activeElement as HTMLElement | null;
    focus ??= active?.dataset.focus ?? active?.closest('.select-control')?.querySelector<HTMLElement>('.select-trigger')?.dataset.focus;
    closeGroupPicker();
    stopDrag();
    const items = visibleTopLevel();
    const groupOptions = items.filter((item): item is Group => typeof item !== 'string');

    function agentRow(id: string, siblings: Item[], from?: Group) {
      const name = agents.get(id)!.name;
      const entry = row(name);
      entry.dataset.editAgent = id;
      directions(entry, id, siblings, name, (target, after) => move(id, from, from, target, after));
      if (groupOptions.length) {
        const select = document.createElement('select');
        select.setAttribute('aria-label', `Group for ${name}`);
        select.append(new Option('Ungrouped', ''), ...groupOptions.map(option => new Option(option.name, option.id)));
        select.value = from?.id ?? '';
        select.addEventListener('change', () => move(id, from, select.value ? group(select.value) : undefined));
        entry.append(select);
        enhanceSelect(select)!.dataset.focus = `group:${id}`;
      }
      return entry;
    }

    editor.replaceChildren(...items.map(item => {
      if (typeof item === 'string') return agentRow(item, items);
      const { id, name } = item;
      const section = document.createElement('section');
      section.className = 'sidebar-edit-group';
      section.dataset.editGroup = id;
      section.setAttribute('aria-label', name);
      const head = row(name);
      head.classList.add('sidebar-edit-heading');
      directions(head, item, items, `group ${name}`, (target, after) => move(item, undefined, undefined, target, after));
      const rename = button('Rename', `Rename group ${name}`);
      rename.dataset.focus = `rename:${id}`;
      rename.addEventListener('click', () => showForm(rename, item));
      const remove = button('Delete', `Delete group ${name}`);
      remove.addEventListener('click', () => {
        layout = [...topLevel().filter(entry => entry !== item), ...item.agents];
        if (renaming === item) hideForm();
        commit(`Deleted group ${name}. Its agents are now ungrouped`);
        create.focus();
      });
      head.append(rename, remove);
      const ids = item.agents.filter(agentId => agents.has(agentId));
      section.append(head, ...ids.map(agentId => agentRow(agentId, ids, item)));
      return section;
    }));
    if (focus) {
      const controls = [...editor.querySelectorAll<HTMLElement>('[data-focus]')];
      const previous = controls.find(control => control.dataset.focus === focus);
      const next = previous?.matches(':disabled') ? previous.parentElement!.querySelector<HTMLElement>('[data-focus]:not(:disabled)') : previous;
      (next ?? create).focus();
    }
  }

  type Drop = { element: HTMLElement; group?: Group; target?: Item; edge: 'before' | 'after' | 'into' };
  let drag: { pointer: number; x: number; y: number; group?: Group; item: Item; row: HTMLElement; started: boolean; drop?: Drop } | undefined;
  let frame = 0;

  function findDrop(x: number, y: number): Drop | undefined {
    const hit = document.elementFromPoint(x, y);
    if (!editor.contains(hit)) return;
    const moving = drag!.item;
    const top = hit?.closest<HTMLElement>('#sidebar-editor > *');
    const next = top ? undefined : Array.from(editor.children).find(element => y < element.getBoundingClientRect().top);
    const element = (top ?? next ?? editor.lastElementChild) as HTMLElement | null;
    if (!element) return;
    const section = element.dataset.editGroup;
    const entry = section === undefined ? undefined : group(section);
    const agentRow = hit?.closest<HTMLElement>('[data-edit-agent]');
    if (agentRow && typeof moving === 'string') {
      const target = agentRow.dataset.editAgent!;
      if (target === moving) return;
      const rect = agentRow.getBoundingClientRect();
      return { element: agentRow, group: entry, target, edge: y < rect.top + rect.height / 2 ? 'before' : 'after' };
    }
    const target = entry ?? element.dataset.editAgent!;
    if (target === moving) return;
    if (!top) return { element, target, edge: next ? 'before' : 'after' };
    const rect = (entry && typeof moving === 'string' ? element.firstElementChild! : element).getBoundingClientRect();
    const fraction = (y - rect.top) / rect.height;
    if (entry && typeof moving === 'string' && fraction >= .25 && fraction <= .75) {
      return { element, group: entry, edge: 'into' };
    }
    return { element, target, edge: fraction < .5 ? 'before' : 'after' };
  }

  function updateDrop() {
    const active = drag!;
    const rect = editor.getBoundingClientRect();
    if (active.x >= rect.left && active.x <= rect.right && active.y >= rect.top && active.y <= rect.bottom) {
      const top = active.y - rect.top;
      const bottom = rect.bottom - active.y;
      if (Math.min(top, bottom) < 36) editor.scrollTop += top < bottom ? -8 : 8;
    }
    const previous = active.drop;
    const next = findDrop(active.x, active.y);
    if (previous?.element !== next?.element || previous?.edge !== next?.edge) {
      previous?.element.removeAttribute('data-drop');
      if (next) next.element.dataset.drop = next.edge;
      active.drop = next;
    }
    frame = requestAnimationFrame(updateDrop);
  }

  function stopDrag() {
    const active = drag;
    if (!active) return;
    drag = undefined;
    cancelAnimationFrame(frame);
    active.row.removeAttribute('data-dragging');
    active.drop?.element.removeAttribute('data-drop');
    if (editor.hasPointerCapture(active.pointer)) editor.releasePointerCapture(active.pointer);
  }

  editor.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || !(event.target as Element).closest('.sidebar-drag')) return;
    const target = event.target as Element;
    const row = target.closest<HTMLElement>('.sidebar-edit-row')!;
    const section = row.closest<HTMLElement>('[data-edit-group]');
    const entry = section ? group(section.dataset.editGroup!) : undefined;
    const agent = row.dataset.editAgent;
    event.preventDefault();
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, group: agent === undefined ? undefined : entry, item: agent ?? entry!, row, started: false };
    editor.setPointerCapture(event.pointerId);
  });
  editor.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId) return;
    if (!drag.started) {
      if (Math.hypot(drag.x - event.clientX, drag.y - event.clientY) < 5) return;
      drag.started = true;
      drag.row.setAttribute('data-dragging', '');
      frame = requestAnimationFrame(updateDrop);
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
  });
  editor.addEventListener('pointerup', event => {
    const active = drag;
    if (active?.pointer !== event.pointerId) return;
    const drop = active.started ? findDrop(event.clientX, event.clientY) : undefined;
    stopDrag();
    if (!drop) return;
    move(active.item, active.group, drop.group, drop.target, drop.edge === 'after');
  });
  for (const name of ['pointercancel', 'lostpointercapture'] as const) {
    editor.addEventListener(name, event => { if (drag?.pointer === event.pointerId) stopDrag(); });
  }

  edit.addEventListener('click', () => {
    closePicker();
    renderEditor();
    dialog.showModal();
  });
  done.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => {
    if (!drag) return;
    event.preventDefault();
    stopDrag();
  });
  dialog.addEventListener('close', () => {
    closeGroupPicker();
    stopDrag();
    hideForm();
    status.textContent = '';
  });

  function close() {
    closePicker();
    if (dialog.open) dialog.close();
  }

  return {
    close,
    render(deviceId: string | undefined, entries: Agent[], selected: string | undefined, state?: ListState) {
      const nextKey = deviceId ? `cloud-agents-sidebar:${deviceId}` : '';
      const newDevice = nextKey !== key;
      if (newDevice) {
        close();
        key = nextKey;
        layout = [];
        try {
          const saved = key && localStorage.getItem(key);
          if (saved) {
            const stored: SavedLayout = JSON.parse(saved);
            layout = Array.isArray(stored) ? stored : [...stored.groups, ...stored.ungrouped];
          }
        } catch {
          // Storage can be unavailable. Use the default layout for this session.
        }
      }
      const previous = [...agents.values()];
      const changed = newDevice || previous.length !== entries.length || entries.some((entry, index) =>
        entry.id !== previous[index].id || entry.name !== previous[index].name);
      agents = new Map(entries.map(agent => [agent.id, agent]));
      if (changed) {
        renderNavigation();
        if (dialog.open) renderEditor();
      }
      updateLabels(selected, state);
    },
  };
}
