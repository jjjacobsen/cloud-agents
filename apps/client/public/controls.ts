import { isBrokerProvider, type Settings } from '../../../packages/protocol/index.ts';

const refreshers = new WeakMap<HTMLSelectElement, () => void>();
let nextId = 0;

export function refreshSelect(select: HTMLSelectElement) {
  refreshers.get(select)?.();
}

export function enhanceSelect(select: HTMLSelectElement) {
  if (refreshers.has(select)) return refreshSelect(select);
  if (select.multiple || select.size > 1) return;

  const id = `select-control-${++nextId}`;
  const labels = Array.from(select.labels ?? []);
  const parentLabel = select.closest('label');
  if (parentLabel) {
    if (!labels.includes(parentLabel)) labels.push(parentLabel);
    const field = document.createElement('span');
    field.className = 'select-field';
    parentLabel.before(field);
    field.append(parentLabel, select);
  }

  const control = document.createElement('span');
  const trigger = document.createElement('button');
  const value = document.createElement('span');
  const popup = document.createElement('span');
  const search = document.createElement('input');
  const list = document.createElement('span');
  const empty = document.createElement('span');
  control.className = 'select-control';
  trigger.className = 'select-trigger';
  trigger.type = 'button';
  trigger.id = id;
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  value.id = `${id}-value`;
  popup.className = 'select-popup';
  popup.id = `${id}-popup`;
  popup.popover = 'auto';
  trigger.setAttribute('popovertarget', popup.id);
  search.type = 'search';
  search.hidden = true;
  search.placeholder = 'Search…';
  search.autocomplete = 'off';
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-expanded', 'true');
  list.className = 'select-options';
  list.id = `${id}-options`;
  list.tabIndex = -1;
  list.setAttribute('role', 'listbox');
  for (const element of [trigger, search]) element.setAttribute('aria-controls', list.id);
  empty.className = 'select-empty';
  empty.setAttribute('role', 'status');
  empty.textContent = 'No matches';

  for (const [index, label] of labels.entries()) {
    label.id ||= `${id}-label-${index}`;
    label.htmlFor = id;
  }
  const labelIds = select.getAttribute('aria-labelledby') || labels.map(label => label.id).join(' ');
  const labelText = select.getAttribute('aria-label');
  if (labelIds && !labelText) {
    trigger.setAttribute('aria-labelledby', `${labelIds} ${value.id}`);
    list.setAttribute('aria-labelledby', labelIds);
  } else list.setAttribute('aria-label', labelText || 'Options');
  search.setAttribute('aria-label', labelText ? `Search ${labelText}` : 'Search options');

  trigger.append(value);
  popup.append(search, list, empty);
  control.append(trigger, popup);
  select.after(control);
  select.hidden = true;

  const viewport = window.visualViewport;
  const isOpen = () => popup.matches(':popover-open');
  const focusTarget = () => search.hidden ? list : search;
  const optionVisible = (option: HTMLOptionElement) => !option.hidden && !option.closest('optgroup')?.hidden;
  let active: HTMLElement | undefined;
  let tracking: AbortController | undefined;

  function position() {
    if (!isOpen()) return tracking?.abort();
    const rect = trigger.getBoundingClientRect();
    const top = viewport?.offsetTop ?? 0;
    const left = viewport?.offsetLeft ?? 0;
    const bottom = top + (viewport?.height ?? window.innerHeight);
    const viewportWidth = viewport?.width ?? document.documentElement.clientWidth;
    const width = Math.min(Math.max(rect.width, 240), viewportWidth - 16);
    if (rect.bottom <= top || rect.top >= bottom) return popup.hidePopover();
    const above = rect.top - top - 14;
    const below = bottom - rect.bottom - 14;
    const flip = below < 220 && above > below;
    popup.classList.toggle('above', flip);
    popup.style.width = `${width}px`;
    popup.style.maxHeight = `${Math.max(0, Math.min(300, flip ? above : below))}px`;
    popup.style.left = `${Math.max(left + 8, Math.min(rect.left, left + viewportWidth - width - 8))}px`;
    popup.style.top = `${flip ? rect.top - 6 : rect.bottom + 6}px`;
  }

  function highlight(option?: HTMLElement) {
    active?.removeAttribute('data-active');
    active = option;
    if (!option) return focusTarget().removeAttribute('aria-activedescendant');
    option.setAttribute('data-active', '');
    focusTarget().setAttribute('aria-activedescendant', option.id);
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }

  function choose(index: number) {
    popup.hidePopover();
    trigger.focus({ preventScroll: true });
    if (select.selectedIndex === index) return;
    select.selectedIndex = index;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function filter(preferred?: string, last = false) {
    const searchKey = (value: string) => value.toLowerCase().replaceAll('_', ' ');
    const query = search.hidden ? '' : searchKey(search.value.trim());
    const matches = Array.from(select.options).flatMap((option, index) => {
      if (!optionVisible(option) || !searchKey(option.label).includes(query)) return [];
      const item = document.createElement('span');
      item.id = `${id}-option-${index}`;
      item.dataset.value = option.value;
      item.textContent = option.label;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(option.selected));
      if (option.matches(':disabled')) item.setAttribute('aria-disabled', 'true');
      else item.addEventListener('click', () => choose(index));
      return item;
    });
    list.replaceChildren(...matches);
    empty.hidden = Boolean(matches.length);
    const options = matches.filter(item => !item.hasAttribute('aria-disabled'));
    highlight(options.find(item => item.dataset.value === preferred) ??
      options.find(item => item.getAttribute('aria-selected') === 'true') ?? options.at(last ? -1 : 0));
  }

  const refresh = () => {
    const selected = select.selectedOptions[0];
    const label = selected?.label ?? 'Select an option';
    if (value.textContent !== label) value.textContent = label;
    trigger.toggleAttribute('data-placeholder', Boolean(selected?.hidden));
    if (!labelIds || labelText) trigger.setAttribute('aria-label', labelText ? `${labelText}: ${value.textContent}` : value.textContent);
    trigger.disabled = select.disabled;
    if (!isOpen()) return;
    if (trigger.matches(':disabled')) popup.hidePopover();
    else filter(active?.dataset.value);
  };
  refreshers.set(select, refresh);
  refresh();
  new MutationObserver(refresh).observe(select, { attributeFilter: ['disabled'] });
  select.addEventListener('change', refresh);
  select.addEventListener('invalid', event => {
    event.preventDefault();
    trigger.focus();
  });

  function open(last = false) {
    if (select.matches(':disabled') || isOpen()) return;
    search.value = '';
    search.hidden = !select.hasAttribute('data-select-search') &&
      Array.from(select.options).filter(optionVisible).length <= 5;
    popup.showPopover();
    position();
    if (!isOpen()) return;
    filter(undefined, last);
    focusTarget().focus({ preventScroll: true });
  }
  trigger.addEventListener('click', event => {
    event.preventDefault();
    if (isOpen()) popup.hidePopover();
    else open();
  });
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open(event.key === 'ArrowUp');
  });
  popup.addEventListener('beforetoggle', event => {
    const opened = (event as ToggleEvent).newState === 'open';
    trigger.setAttribute('aria-expanded', String(opened));
    if (opened) {
      tracking = new AbortController();
      const { signal } = tracking;
      window.addEventListener('resize', position, { signal });
      window.addEventListener('scroll', event => {
        if (event.target !== list) position();
      }, { capture: true, passive: true, signal });
      viewport?.addEventListener('resize', position, { signal });
      viewport?.addEventListener('scroll', position, { signal });
    } else {
      tracking?.abort();
      highlight();
    }
  });
  search.addEventListener('input', event => {
    event.stopPropagation();
    filter();
  });
  popup.addEventListener('keydown', event => {
    if (event.isComposing) return;
    switch (event.key) {
      case 'Home':
      case 'End':
        if (!search.hidden) return;
        // Fall through to list navigation.
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const options = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled])'));
        const current = active ? options.indexOf(active) : -1;
        const forward = event.key === 'ArrowDown';
        const last = options.length - 1;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? last :
          current < 0 ? (forward ? 0 : last) : Math.min(Math.max(current + (forward ? 1 : -1), 0), last);
        highlight(options[next]);
        break;
      }
      case ' ':
        if (!search.hidden) return;
        // Fall through to option selection.
      case 'Enter':
        event.preventDefault();
        active?.click();
        break;
      case 'Escape':
        event.preventDefault();
        popup.hidePopover();
        trigger.focus({ preventScroll: true });
        break;
      case 'Tab':
        popup.hidePopover();
        trigger.focus({ preventScroll: true });
        break;
    }
  });
  return trigger;
}

type Agent = Settings['agents'][number];
type ModelSettings = Omit<Agent, 'instructions'>;
type OptionalRole = 'image' | 'classifier';
type ModelChoices = Pick<Agent, 'orchestrator' | 'worker'> & { [K in OptionalRole]?: Agent[K] | null };
type Choice = { provider: string; modelId: string; thinking?: string } | null;
const editors = new WeakMap<HTMLFormElement, ReturnType<typeof mount>>();
const inherit = { provider: '', modelId: '', thinking: '' };
const unselected = '\0';

export function modelFields(form: HTMLFormElement, agent: ModelSettings) {
  let editor = editors.get(form);
  if (!editor) editors.set(form, editor = mount(form));
  editor.update(agent);
}

export function changedModelChoices(form: HTMLFormElement): ModelChoices {
  return editors.get(form)?.changed() ?? {};
}

function sameChoice(a: Choice | undefined, b: Choice | undefined) {
  return (a?.provider ?? '') === (b?.provider ?? '') && (a?.modelId ?? '') === (b?.modelId ?? '') && (a?.thinking ?? '') === (b?.thinking ?? '');
}

function selectField(labelText: string, name: string, container: HTMLElement, searchable: boolean) {
  const label = document.createElement('label');
  const select = document.createElement('select');
  select.name = name;
  select.toggleAttribute('data-select-search', searchable);
  label.append(labelText, select);
  container.append(label);
  enhanceSelect(select);
  return select;
}

function setOptions(select: HTMLSelectElement, options: HTMLOptionElement[], preferred: string) {
  const value = options.some(option => option.value === preferred) ? preferred : options[0].value;
  if (select.options.length !== options.length || options.some((option, i) => {
    const current = select.options[i];
    return option.value !== current.value || option.label !== current.label || option.hidden !== current.hidden;
  })) select.replaceChildren(...options);
  else if (select.value === value) return;
  select.value = value;
  refreshSelect(select);
}

function placeholder(label: string, value = '') {
  const option = new Option(label, value);
  option.hidden = true;
  return option;
}

function mount(form: HTMLFormElement) {
  let agent: ModelSettings;
  const draft: ModelChoices = {};
  let choices: ModelChoices;
  let textReady: boolean;
  const container = form.querySelector<HTMLElement>('.model-settings')!;
  const sections = document.createElement('fieldset');
  sections.className = 'model-roles';
  const notice = document.createElement('p');
  notice.className = 'model-selection-status';
  notice.textContent = 'No chat models available';
  notice.setAttribute('role', 'status');
  container.append(sections, notice);

  function role(title: string, name: string, parent: HTMLElement) {
    const section = document.createElement('section');
    const heading = document.createElement('h3');
    const fields = document.createElement('div');
    heading.textContent = title;
    fields.className = 'model-fields';
    section.append(heading, fields);
    parent.append(section);
    return {
      section, fields,
      provider: selectField('Provider', `${name}Provider`, fields, true),
      model: selectField('Model', name, fields, true),
    };
  }

  function textRole(title: string, name: 'orchestrator' | 'worker') {
    const fields = role(title, name, sections);
    const thinking = selectField('Thinking', `${name}Thinking`, fields.fields, false);
    fields.provider.addEventListener('change', () => {
      draft[name] = { provider: fields.provider.value, modelId: '', thinking: '' };
      render();
    });
    fields.model.addEventListener('change', () => {
      const modelId = fields.model.value;
      draft[name] = { provider: modelId ? fields.provider.value || orchestrator.provider.value : '', modelId, thinking: '' };
      render();
    });
    thinking.addEventListener('change', () => {
      draft[name] = { ...choices[name]!, thinking: thinking.value };
      render();
    });
    return { ...fields, thinking };
  }
  const orchestrator = textRole('Orchestrator', 'orchestrator');
  const worker = textRole('Subagents', 'worker');

  function optionalRole(title: string, name: OptionalRole) {
    const fields = role(title, name, container);
    fields.section.className = 'optional-model-settings';
    fields.provider.addEventListener('change', () => {
      draft[name] = fields.provider.value ? { provider: fields.provider.value, modelId: '' } : null;
      render();
    });
    fields.model.addEventListener('change', () => {
      draft[name] = { provider: fields.provider.value, modelId: fields.model.value };
      render();
    });
    return fields;
  }
  const optional = { image: optionalRole('Image generation', 'image'), classifier: optionalRole('Classifier', 'classifier') };

  function render() {
    choices = {};
    textReady = false;
    const catalog = agent.catalog;
    const providers = new Map(catalog?.providers.filter(({ id, connected }) => connected && isBrokerProvider(id)).map(({ id, name }) => [id, name]));
    const options = (models: { provider: string }[]) => [...new Set(models.map(({ provider }) => provider))]
      .map(id => new Option(providers.get(id)!, id));
    const models = catalog?.models.filter(model => providers.has(model.provider)) ?? [];
    const modelOptions = (provider: string) => models.filter(model => model.provider === provider).map(({ id }) => new Option(id, id));
    const missingProvider = () => placeholder('Choose a provider', unselected);
    const missingModel = () => placeholder('Choose a model');
    const inherited = (label: string) => new Option(`${label} (inherited)`, '');
    const levelLabel = (level: string) => level.charAt(0).toUpperCase() + level.slice(1);

    for (const name of ['image', 'classifier'] as const) {
      const fields = optional[name];
      const eligible = catalog?.[`${name}Models`]?.filter(model => providers.has(model.provider)) ?? [];
      const selected = draft[name] === undefined ? agent[name] : draft[name];
      fields.section.hidden = fields.provider.disabled = !catalog || (!eligible.length && !selected && !agent[name]);
      setOptions(fields.provider, [missingProvider(), new Option('None', ''), ...options(eligible)], selected?.provider ?? '');
      const provider = fields.provider.value;
      fields.model.disabled = !provider || provider === unselected;
      setOptions(fields.model, [placeholder(provider ? 'Choose a model' : `No ${name} model`),
        ...eligible.filter(model => model.provider === provider).map(({ modelId }) => new Option(modelId, modelId))], selected?.modelId ?? '');
      if (!fields.section.hidden && provider === '') choices[name] = null;
      else if (fields.model.value) choices[name] = { provider, modelId: fields.model.value };
    }

    sections.hidden = orchestrator.provider.disabled = !models.length;
    notice.hidden = !catalog || !sections.hidden;
    const primary = draft.orchestrator ?? agent.orchestrator ?? inherit;
    setOptions(orchestrator.provider, [missingProvider(), ...options(models)], primary.provider);
    orchestrator.model.disabled = orchestrator.provider.value === unselected;
    setOptions(orchestrator.model, [missingModel(), ...modelOptions(primary.provider)], primary.modelId);
    const primaryModel = models.find(model => model.provider === primary.provider && model.id === primary.modelId);
    const primaryValid = thinkingOptions(orchestrator.thinking, primaryModel?.levels, primary.thinking, new Option('Provider default', ''));
    choices.orchestrator = primary;
    worker.section.hidden = worker.provider.disabled = !primaryModel;
    const secondary = draft.worker ?? agent.worker ?? inherit;
    const workerProviders = primaryModel ? [inherited(providers.get(primary.provider)!), ...options(models)] : [];
    setOptions(worker.provider, [missingProvider(), ...workerProviders], secondary.modelId && !secondary.provider ? unselected : secondary.provider);
    const workerProvider = worker.provider.value;
    const canInherit = primaryModel && !secondary.provider && !secondary.modelId;
    const workerOptions = modelOptions(workerProvider || primary.provider);
    worker.model.disabled = workerProvider === unselected;
    setOptions(worker.model, [canInherit ? inherited(primary.modelId) : missingModel(), ...workerOptions], secondary.modelId);
    const workerModel = primaryModel && (canInherit ? primaryModel : models.find(model => model.provider === secondary.provider && model.id === secondary.modelId));
    const levels = workerModel?.levels;
    const defaultThinking = !primary.thinking || levels?.includes(primary.thinking)
      ? inherited(primary.thinking ? levelLabel(primary.thinking) : 'Provider default') : new Option('Provider default', '');
    const workerValid = thinkingOptions(worker.thinking, levels, secondary.thinking, defaultThinking);
    choices.worker = secondary;
    textReady = primaryValid && workerValid;

    function thinkingOptions(select: HTMLSelectElement, levels: string[] | undefined, selected: string, defaultOption: HTMLOptionElement) {
      select.disabled = !levels;
      const valid = Boolean(levels && (!selected || levels.includes(selected)));
      setOptions(select, levels
        ? [placeholder('Choose a thinking level', unselected), defaultOption, ...levels.map(level => new Option(levelLabel(level), level))]
        : [placeholder('Choose a model first')], selected);
      return valid;
    }
  }

  return {
    update(next: ModelSettings) {
      for (const name of ['orchestrator', 'worker', 'image', 'classifier'] as const) {
        if (!sameChoice(agent?.[name], next[name]) && sameChoice(draft[name], next[name])) delete draft[name];
      }
      agent = { ...next };
      render();
    },
    changed(): ModelChoices {
      const textChanged = textReady && (['orchestrator', 'worker'] as const).some(name => draft[name] && !sameChoice(draft[name], agent[name]));
      const result: ModelChoices = textChanged ? { orchestrator: choices.orchestrator, worker: choices.worker } : {};
      for (const name of ['image', 'classifier'] as const) {
        const choice = choices[name];
        if (choice !== undefined && !sameChoice(choice, agent[name])) result[name] = choice;
      }
      return result;
    },
  };
}
