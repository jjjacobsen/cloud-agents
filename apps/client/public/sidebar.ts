import type { Agent } from '../../../packages/protocol/index.ts';

type Group = { id: string; name: string; collapsed: boolean; agents: string[] };
type Layout = { groups: Group[]; ungrouped: string[] };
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
  let layout: Layout = { groups: [], ungrouped: [] };
  let renaming: Group | undefined;
  let formTrigger: HTMLButtonElement;

  function group(id: string) { return layout.groups.find(entry => entry.id === id)!; }
  function groupName(id: string) { return id ? group(id).name : 'Ungrouped'; }
  function bucket(id: string) { return id ? group(id).agents : layout.ungrouped; }

  function ungrouped() {
    const assigned = new Set([...layout.ungrouped, ...layout.groups.flatMap(entry => entry.agents)]);
    return [...layout.ungrouped, ...Array.from(agents.keys()).filter(id => !assigned.has(id))];
  }

  function save(message = '') {
    try {
      localStorage.setItem(key, JSON.stringify(layout));
    } catch {
      message = 'Cannot save agent groups in this browser';
    }
    status.textContent = message;
  }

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
  }
  search.addEventListener('input', filterNavigation);

  function closePicker() {
    if (nav.matches(':popover-open')) nav.hidePopover();
    search.value = '';
    filterNavigation();
  }

  function fitPicker() {
    closePicker();
    if (mobile.matches) nav.setAttribute('popover', 'auto');
    else nav.removeAttribute('popover');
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
    const rows = (ids: string[]) => ids.filter(id => agents.has(id)).map(id => {
      let link = links.get(id);
      if (!link) {
        link = template.content.firstElementChild!.cloneNode(true) as HTMLAnchorElement;
        links.set(id, link);
      }
      if (link === active) focus = link;
      return link;
    });
    const sections = layout.groups.map(entry => {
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
      list.append(...rows(entry.agents));
      toggle.setAttribute('aria-controls', list.id);
      toggle.addEventListener('click', () => {
        entry.collapsed = !entry.collapsed;
        save();
        filterNavigation();
      });
      if (activeGroup === entry.id) focus = toggle;
      section.append(toggle, list);
      return section;
    });
    navLinks.replaceChildren(...sections, ...rows(ungrouped()));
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
    if (!name || normalized === 'ungrouped' || layout.groups.some(entry => entry !== renaming && entry.name.toLowerCase() === normalized)) {
      nameInput.setCustomValidity(!name ? 'Enter a group name' : 'Use a different group name');
      nameInput.reportValidity();
      return;
    }
    const entry = renaming ?? { id: crypto.randomUUID(), name, collapsed: false, agents: [] };
    const action = renaming ? 'Renamed' : 'Created';
    if (!renaming) layout.groups.push(entry);
    entry.name = name;
    hideForm();
    commit(`${action} group ${name}`, `rename:${entry.id}`);
  });

  function commit(message: string, focus?: string) {
    save(message);
    renderNavigation();
    renderEditor(focus);
  }

  function moveGroup(id: string, target: string, after: boolean) {
    if (id === target) return;
    const moving = group(id);
    layout.groups.splice(layout.groups.indexOf(moving), 1);
    insert(layout.groups, moving, group(target), after);
    commit(`${moving.name}, group ${layout.groups.indexOf(moving) + 1} of ${layout.groups.length}`);
  }

  function moveAgent(id: string, from: string, to: string, target?: string, after = false) {
    if (id === target) return;
    layout.ungrouped = ungrouped();
    const source = bucket(from);
    source.splice(source.indexOf(id), 1);
    const destination = bucket(to);
    insert(destination, id, target, after);
    const visible = destination.filter(agentId => agents.has(agentId));
    commit(`${agents.get(id)!.name} in ${groupName(to)}, ${visible.indexOf(id) + 1} of ${visible.length}`);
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

  function directions(element: HTMLElement, id: string, ids: string[], title: string, move: (target: string, after: boolean) => void) {
    const index = ids.indexOf(id);
    for (const delta of [-1, 1]) {
      const up = delta < 0;
      const label = up ? 'up' : 'down';
      const control = button(up ? '↑' : '↓', `Move ${title} ${label}`);
      control.dataset.focus = `${label}:${id}`;
      control.disabled = !ids[index + delta];
      control.addEventListener('click', () => move(ids[index + delta], !up));
      element.append(control);
    }
  }

  function renderEditor(focus = (document.activeElement as HTMLElement)?.dataset.focus) {
    const groupIds = layout.groups.map(entry => entry.id);
    editor.replaceChildren(...[...groupIds, ''].map(id => {
      const title = groupName(id);
      const section = document.createElement('section');
      section.className = 'sidebar-edit-group';
      section.dataset.editGroup = id;
      section.setAttribute('aria-label', title);
      const head = row(title);
      head.classList.add('sidebar-edit-heading');
      if (id) {
        directions(head, id, groupIds, `group ${title}`, (target, after) => moveGroup(id, target, after));
        const rename = button('Rename', `Rename group ${title}`);
        rename.dataset.focus = `rename:${id}`;
        rename.addEventListener('click', () => showForm(rename, group(id)));
        const remove = button('Delete', `Delete group ${title}`);
        remove.addEventListener('click', () => {
          layout.ungrouped = [...ungrouped(), ...group(id).agents];
          layout.groups = layout.groups.filter(entry => entry.id !== id);
          if (renaming?.id === id) hideForm();
          commit(`Deleted group ${title}. Its agents are now ungrouped`);
          create.focus();
        });
        head.append(rename, remove);
      } else head.querySelector('.sidebar-drag')!.remove();
      const ids = (id ? bucket(id) : ungrouped()).filter(agentId => agents.has(agentId));
      section.append(head, ...ids.map(agentId => {
        const name = agents.get(agentId)!.name;
        const entry = row(name);
        entry.dataset.editAgent = agentId;
        directions(entry, agentId, ids, name, (target, after) => moveAgent(agentId, id, id, target, after));
        if (groupIds.length) {
          const select = document.createElement('select');
          select.setAttribute('aria-label', `Group for ${name}`);
          select.dataset.focus = `group:${agentId}`;
          select.append(...['', ...groupIds].map(groupId => new Option(groupName(groupId), groupId)));
          select.value = id;
          select.addEventListener('change', () => moveAgent(agentId, id, select.value));
          entry.append(select);
        }
        return entry;
      }));
      return section;
    }));
    if (focus) {
      const controls = [...editor.querySelectorAll<HTMLElement>('[data-focus]')];
      const previous = controls.find(control => control.dataset.focus === focus);
      const next = previous?.matches(':disabled') ? previous.parentElement!.querySelector<HTMLElement>('[data-focus]:not(:disabled)') : previous;
      (next ?? create).focus();
    }
  }

  type Drop = { element: HTMLElement; group: string; target?: string; edge: 'before' | 'after' | 'into' };
  let drag: { pointer: number; x: number; y: number; group: string; agent?: string; row: HTMLElement; started: boolean; drop?: Drop } | undefined;
  let frame = 0;

  function findDrop(x: number, y: number): Drop | undefined {
    const hit = document.elementFromPoint(x, y);
    const section = hit?.closest<HTMLElement>('[data-edit-group]');
    if (!section) return;
    const id = section.dataset.editGroup!;
    const agentRow = hit?.closest<HTMLElement>('[data-edit-agent]');
    if (drag!.agent) {
      if (!agentRow) return { element: section, group: id, edge: 'into' };
      const target = agentRow.dataset.editAgent!;
      if (target === drag!.agent) return;
      const rect = agentRow.getBoundingClientRect();
      return { element: agentRow, group: id, target, edge: y < rect.top + rect.height / 2 ? 'before' : 'after' };
    }
    if (!id || id === drag!.group) return;
    const header = section.firstElementChild!.getBoundingClientRect();
    return { element: section, group: id, edge: y < header.top + header.height / 2 ? 'before' : 'after' };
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
    const group = row.closest<HTMLElement>('[data-edit-group]')!.dataset.editGroup!;
    event.preventDefault();
    drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, group, agent: row.dataset.editAgent, row, started: false };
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
    const after = drop.edge === 'after';
    if (active.agent) moveAgent(active.agent, active.group, drop.group, drop.target, after);
    else moveGroup(active.group, drop.group, after);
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
        layout = { groups: [], ungrouped: [] };
        try {
          const saved = key && localStorage.getItem(key);
          if (saved) layout = JSON.parse(saved);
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
        if (dialog.open) {
          stopDrag();
          renderEditor();
        }
      }
      updateLabels(selected, state);
    },
  };
}
