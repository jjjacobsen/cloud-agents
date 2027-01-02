import type { Agent, AgentGroup, AgentLayout } from '../../../packages/protocol/index.ts';
import type { PendingProvisioning } from '../../../packages/protocol/provisioning.ts';
import { enhanceSelect } from './controls.ts';
import { provisioningPath } from './provisioning.ts';

type Item = AgentLayout[number];
type Group = AgentGroup;
type LocalGroup = Group & { collapsed: boolean };
type SavedLayout = (LocalGroup | string)[] | { groups: LocalGroup[]; ungrouped: string[] };
export type ListState = 'connecting' | 'reconnecting' | 'disconnected';

const statusLabels = { idle: 'Idle', running: 'Running', finished: 'Finished', error: 'Error', offline: 'Offline', connecting: 'Connecting', disconnected: 'Disconnected' };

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

export function setupSidebar(agentPath: (agent: Agent) => string, saveLayout: (body: { previous?: AgentLayout; layout: AgentLayout; names: Record<string, string> }) => Promise<unknown>) {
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
  const cancel = document.querySelector<HTMLButtonElement>('#sidebar-cancel')!;
  const save = document.querySelector<HTMLButtonElement>('#sidebar-save')!;
  const create = document.querySelector<HTMLButtonElement>('#sidebar-new-group')!;
  const form = document.querySelector<HTMLFormElement>('#sidebar-group-form')!;
  const nameInput = form.querySelector('input')!;
  const editor = document.querySelector<HTMLElement>('#sidebar-editor')!;
  const status = document.querySelector<HTMLElement>('#sidebar-status')!;
  const mobile = matchMedia('(max-width: 620px)');
  const links = new Map<string, HTMLButtonElement>();
  let agents = new Map<string, Agent>();
  let pending = new Map<string, PendingProvisioning>();
  let key = '';
  let admin = false;
  let legacy: AgentLayout = [];
  let shared: AgentLayout | undefined;
  let sharedKey: string | undefined;
  let previousLayout: AgentLayout | undefined;
  let collapsed = new Set<string>();
  let layout: AgentLayout = [];
  const draftedNames = new Map<string, string>();
  let renaming: Group | undefined;
  let formTrigger: HTMLButtonElement;
  let saving = false;

  function groups() { return layout.filter((item): item is Group => typeof item !== 'string'); }
  function group(id: string) { return groups().find(item => item.id === id)!; }

  function topLevel(items = layout) {
    const assigned = new Set(items.flatMap(item => typeof item === 'string' ? [item] : item.agents));
    return [...items, ...Array.from(agents.keys()).filter(id => !assigned.has(id))];
  }

  function visibleTopLevel(items = layout) {
    return topLevel(items).filter(item => typeof item === 'string' ? agents.has(item) : admin || item.agents.some(id => agents.has(id)));
  }

  function shortName(id: string, items?: AgentLayout) {
    const name = agents.get(id)!.name;
    const entry = items?.find((item): item is Group => typeof item !== 'string' && item.agents.includes(id));
    const prefix = entry && `${entry.name} - `;
    return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
  }

  function editorName(id: string, group?: Group) {
    return draftedNames.get(id) ?? shortName(id, shared ?? (group ? [group] : undefined));
  }

  function report(message: string, error = false) {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  }

  function updateSave() {
    save.disabled = saving || !form.hidden;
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
      link.hidden = Boolean(query) && !(pending.get(id) ?? agents.get(id))!.name.toLowerCase().includes(query);
      if (!link.hidden) count++;
    }
    for (const element of navLinks.querySelectorAll<HTMLElement>('.agent-group')) {
      const id = element.dataset.group!;
      const toggle = element.querySelector('button')!;
      const children = element.querySelector<HTMLElement>('.agent-group-links')!;
      const expanded = Boolean(query) || !collapsed.has(id);
      element.hidden = Boolean(query) && !children.querySelector('.agent:not([hidden])');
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
    for (const id of links.keys()) if (!agents.has(id) && !pending.has(id)) links.delete(id);
    const agentLink = (id: string) => {
      let link = links.get(id);
      if (!link) {
        link = template.content.firstElementChild!.cloneNode(true) as HTMLButtonElement;
        links.set(id, link);
      }
      if (link === active) focus = link;
      return link;
    };
    const scroll = nav.scrollTop;
    navLinks.replaceChildren(...visibleTopLevel(shared ?? legacy).map(entry => {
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
        if (!collapsed.delete(entry.id)) collapsed.add(entry.id);
        try {
          localStorage.setItem(`${key}:collapsed`, JSON.stringify([...collapsed]));
        } catch {
          // Keep the current collapse state when storage is unavailable.
        }
        filterNavigation();
      });
      if (activeGroup === entry.id) focus = toggle;
      section.append(toggle, list);
      return section;
    }), ...Array.from(pending.keys()).filter(id => !agents.has(id)).map(agentLink));
    filterNavigation();
    nav.scrollTop = scroll;
    focus?.focus({ preventScroll: true });
  }

  function updateLabels(selected: string | undefined, state?: ListState) {
    const displayStatus = (agent: Agent) => state === 'disconnected' && agent.status !== 'offline' ? state : agent.status;
    for (const [id, link] of links) {
      const job = pending.get(id);
      const agent = agents.get(id);
      const current = job ? 'connecting' : displayStatus(agent!);
      const label = job?.status === 'creating' ? 'Creating' : statusLabels[current];
      const name = agent ? shortName(id, shared) : job!.name;
      const fullName = (job ?? agent)!.name;
      link.dataset.route = job ? provisioningPath(id) : agentPath(agent!);
      link.toggleAttribute('data-pending', Boolean(job));
      link.setAttribute('aria-label', `${fullName}: ${label}${job ? '. View progress' : ''}`);
      link.setAttribute('aria-current', String(!job && id === selected));
      link.querySelector('.avatar')!.textContent = name.charAt(0).toUpperCase();
      link.querySelector('strong')!.textContent = name;
      link.querySelector('.agent-status')!.textContent = job ? `${label}…` : label;
      link.querySelector<HTMLElement>('.dot')!.dataset.state = current;
    }
    const current = selected && agents.get(selected);
    const mobileState = current && displayStatus(current);
    mobileLabel.textContent = current ? current.name : 'Agents';
    mobileStatus.dataset.state = mobileState ?? '';
    mobileTrigger.setAttribute('aria-label', current && mobileState ? `Agents: ${current.name}, ${statusLabels[mobileState]}` : 'Agents');
  }

  function showForm(trigger: HTMLButtonElement, entry?: Group) {
    formTrigger = trigger;
    renaming = entry;
    nameInput.value = entry?.name ?? '';
    nameInput.setCustomValidity('');
    form.hidden = false;
    updateSave();
    nameInput.select();
    nameInput.focus();
  }

  function hideForm() {
    form.hidden = true;
    renaming = undefined;
    updateSave();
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
    const entry = renaming ?? { id: crypto.randomUUID(), name, agents: [] };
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
    report(message);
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
    const selection = active instanceof HTMLInputElement ? [active.selectionStart, active.selectionEnd] as const : undefined;
    const scroll = editor.scrollTop;
    focus ??= active?.dataset.focus ?? active?.closest('.select-control')?.querySelector<HTMLElement>('.select-trigger')?.dataset.focus;
    closeGroupPicker();
    stopDrag();
    const items = visibleTopLevel();
    const groupOptions = items.filter((item): item is Group => typeof item !== 'string');

    function agentRow(id: string, siblings: Item[], from?: Group) {
      const name = editorName(id, from);
      const entry = row(name);
      entry.dataset.editAgent = id;
      const input = document.createElement('input');
      input.className = 'sidebar-row-name';
      input.value = name;
      input.maxLength = 64;
      input.setAttribute('aria-label', `Name for ${agents.get(id)!.name}`);
      input.dataset.focus = `name:${id}`;
      input.addEventListener('input', () => {
        draftedNames.set(id, input.value);
        report('');
      });
      entry.querySelector('.sidebar-row-name')!.replaceWith(input);
      directions(entry, id, siblings, name, (target, after) => move(id, from, from, target, after));
      if (groupOptions.length) {
        const select = document.createElement('select');
        select.setAttribute('aria-label', `Group for ${name}`);
        select.setAttribute('data-select-search', '');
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
    editor.scrollTop = scroll;
    if (focus) {
      const controls = [...editor.querySelectorAll<HTMLElement>('[data-focus]')];
      const previous = controls.find(control => control.dataset.focus === focus);
      const next = previous?.matches(':disabled') ? previous.parentElement!.querySelector<HTMLElement>('[data-focus]:not(:disabled)') : previous;
      (next ?? create).focus({ preventScroll: true });
      if (next instanceof HTMLInputElement && selection) next.setSelectionRange(...selection);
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
    if (!admin || saving || edit.ariaDisabled === 'true') return;
    closePicker();
    previousLayout = shared;
    layout = structuredClone(visibleTopLevel(shared ?? legacy)).map(item => typeof item === 'string' ? item : {
      ...item, agents: item.agents.filter(id => agents.has(id)),
    });
    draftedNames.clear();
    renderEditor();
    dialog.showModal();
  });
  cancel.addEventListener('click', () => dialog.close());
  save.addEventListener('click', async () => {
    const entries = visibleTopLevel();
    const next = entries.map(item => typeof item === 'string' ? item : { ...item, agents: item.agents.filter(id => agents.has(id)) });
    const names = Object.fromEntries(next.flatMap(item => typeof item === 'string'
      ? [[item, editorName(item)] as const] : item.agents.map(id => [id, editorName(id, item)] as const)));
    saving = true;
    updateSave();
    create.disabled = cancel.disabled = editor.inert = true;
    report('Saving…');
    try {
      await saveLayout({ previous: previousLayout, layout: next, names });
      dialog.close();
    } catch (error) {
      if (dialog.open) report(error instanceof Error ? error.message : 'Could not save agent groups', true);
    } finally {
      saving = false;
      create.disabled = cancel.disabled = editor.inert = false;
      updateSave();
      if (dialog.open) save.focus({ preventScroll: true });
    }
  });
  dialog.addEventListener('cancel', event => {
    if (!drag && !saving) return;
    event.preventDefault();
    stopDrag();
  });
  dialog.addEventListener('close', () => {
    closeGroupPicker();
    stopDrag();
    hideForm();
    report('');
  });

  function close() {
    closePicker();
    if (dialog.open) dialog.close();
  }

  function keyboardRoute(direction: 1 | -1): string {
    const ordered = Array.from(navLinks.querySelectorAll<HTMLButtonElement>('.agent:not([data-pending])'));
    // Keep the selected agent's position even if its row is hidden.
    const current = ordered.findIndex(link => link.getAttribute('aria-current') === 'true');
    const start = current === -1 && direction === -1 ? ordered.length : current;
    for (let index = start + direction; index >= 0 && index < ordered.length; index += direction) {
      const link = ordered[index];
      if (link.closest('[hidden]')) continue;
      link.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return link.dataset.route!;
    }
    return '/';
  }

  return {
    close,
    keyboardRoute,
    render(device: { id: string; admin: boolean } | undefined, entries: Agent[], nextLayout: AgentLayout | undefined, selected: string | undefined,
        state?: ListState, pendingJobs: PendingProvisioning[] = []) {
      const nextKey = device ? `cloud-agents-sidebar:${device.id}` : '';
      const newDevice = nextKey !== key;
      admin = Boolean(device?.admin);
      edit.hidden = !admin;
      edit.ariaDisabled = String(state === 'connecting' || state === 'disconnected');
      if (newDevice) {
        close();
        key = nextKey;
        legacy = [];
        collapsed = new Set();
        try {
          const saved = key && localStorage.getItem(key);
          if (saved) {
            const stored: SavedLayout = JSON.parse(saved);
            const items = Array.isArray(stored) ? stored : [...stored.groups, ...stored.ungrouped];
            legacy = items;
            for (const item of items) if (typeof item !== 'string' && item.collapsed) collapsed.add(item.id);
          }
          const savedCollapse = key && localStorage.getItem(`${key}:collapsed`);
          if (savedCollapse) collapsed = new Set(JSON.parse(savedCollapse));
        } catch {
          // Storage can be unavailable. Use the default layout for this session.
        }
      }
      const nextSharedKey = nextLayout && JSON.stringify(nextLayout);
      const layoutChanged = nextSharedKey !== sharedKey;
      if (layoutChanged) {
        shared = nextLayout;
        sharedKey = nextSharedKey;
      }
      const previous = agents;
      const changed = previous.size !== entries.length || entries.some(entry => previous.get(entry.id)?.name !== entry.name);
      agents = new Map(entries.map(agent => [agent.id, agent]));
      const jobs = admin ? pendingJobs : [];
      const jobsChanged = pending.size !== jobs.length || jobs.some(job => pending.get(job.id)?.name !== job.name);
      pending = new Map(jobs.map(job => [job.id, job]));
      if (newDevice || changed || layoutChanged || jobsChanged) renderNavigation();
      if (changed && dialog.open) {
        for (const group of groups()) group.agents = group.agents.filter(id => agents.has(id));
        layout = layout.filter(item => typeof item !== 'string' || agents.has(item));
        for (const entry of entries) {
          if (previous.has(entry.id)) continue;
          const group = shared?.find((item): item is Group => typeof item !== 'string' && item.agents.includes(entry.id));
          const target = group && groups().find(item => item.id === group.id);
          if (target) target.agents.push(entry.id);
        }
        renderEditor();
      }
      updateLabels(selected, state);
    },
  };
}
