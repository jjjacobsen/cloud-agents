import { legacyBrokerProviders, localProviderId, type AuthorizationRequest, type LocalProviderRequest, type ModelCatalog, type ModelChoice, type ProviderEvent, type Settings } from '../../../packages/protocol/index.ts';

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

function selectField(labelText: string, name: string, container: HTMLElement, searchable = false) {
  const label = document.createElement('label');
  const select = document.createElement('select');
  select.name = name;
  select.toggleAttribute('data-select-search', searchable);
  label.append(labelText, select);
  container.append(label);
  enhanceSelect(select);
  return select;
}

function setOptions(select: HTMLSelectElement, options: HTMLOptionElement[], preferred: string, fallback = options[0]?.value ?? '') {
  select.replaceChildren(...options);
  select.value = options.some(option => option.value === preferred) ? preferred : fallback;
  refreshSelect(select);
}

function placeholder(label: string) {
  const option = new Option(label, '');
  option.hidden = true;
  return option;
}

const levelLabel = (level: string) => level.charAt(0).toUpperCase() + level.slice(1);
const isBrokerProvider = (id: string) => /^broker-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

export function modelFields(form: HTMLFormElement, agent: Settings['agents'][number], onCatalogChange: (form: HTMLFormElement) => void) {
  let catalog = agent.catalog;
  if (!catalog) return;
  let primary = agent.orchestrator;
  let secondary = agent.worker;
  const container = form.querySelector<HTMLElement>('.model-settings')!;
  const sections = document.createElement('fieldset');
  const notice = document.createElement('p');
  sections.className = 'model-roles';
  notice.className = 'model-selection-status';
  notice.setAttribute('role', 'status');
  container.replaceChildren(sections, notice);

  function providerName(id: string) {
    const name = catalog!.providers.find(provider => provider.id === id)?.name;
    if (isBrokerProvider(id)) return `Shared: ${name ?? 'Unavailable connection'}`;
    return `VM-local: ${name ?? (id === localProviderId ? 'Local OpenAI-compatible' : id)}`;
  }

  function showNotice(message: string) {
    if (notice.textContent !== message) notice.textContent = message;
  }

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
  function textRole(title: string, name: string) {
    const fields = role(title, name, sections);
    return { ...fields, thinking: selectField('Thinking', `${name}Thinking`, fields.fields) };
  }
  const orchestrator = textRole('Orchestrator', 'orchestrator');
  const worker = textRole('Subagents', 'worker');
  function optionalRole(title: string, name: 'image' | 'classifier') {
    const fields = role(title, name, container);
    fields.section.className = 'optional-model-settings';
    const status = document.createElement('p');
    status.className = 'model-selection-status';
    status.setAttribute('role', 'status');
    fields.section.append(status);
    let selected = agent[name];
    let shown = Boolean(selected);

    function render() {
      const availableModels = catalog![`${name}Models`] ?? [];
      shown ||= Boolean(availableModels.length);
      fields.section.hidden = fields.provider.disabled = !shown;
      const provider = selected?.provider ?? '';
      const available = new Set(availableModels.map(model => model.provider));
      if (provider) available.add(provider);
      setOptions(fields.provider, [new Option('None', ''), ...[...available].map(id => new Option(providerName(id), id))], provider);

      const modelId = selected?.modelId ?? '';
      const options = availableModels.filter(model => model.provider === provider).map(model => new Option(model.modelId, model.modelId));
      if (modelId && !options.some(option => option.value === modelId)) {
        const unavailable = new Option(`${modelId} (unavailable)`, modelId);
        unavailable.disabled = true;
        options.unshift(unavailable);
      }
      fields.model.disabled = !provider;
      setOptions(fields.model, [placeholder(provider ? 'Choose a model' : `No ${name} model`), ...options], modelId);
      status.textContent = provider && !modelId ? 'Choose a model, then save' : '';
    }
    fields.provider.addEventListener('change', () => {
      selected = fields.provider.value ? { provider: fields.provider.value, modelId: '' } : undefined;
      render();
    });
    fields.model.addEventListener('change', () => {
      selected = { provider: fields.provider.value, modelId: fields.model.value };
      render();
    });
    return render;
  }
  const renderImage = optionalRole('Image generation', 'image');
  const renderClassifier = optionalRole('Classifier', 'classifier');

  function renderModels() {
    const { provider: defaultProvider, defaultModel, providers, models } = catalog!;
    sections.hidden = sections.disabled = !models.length && !(primary?.modelId || defaultModel);
    if (sections.hidden) {
      showNotice(providers.some(provider => provider.connected) ? 'No chat models available' : 'Connect a provider to choose a model');
      return;
    }
    const available = [...new Set(models.map(model => model.provider))];
    const providerOptions = (selected: string) => [...new Set([...available, ...(selected ? [selected] : [])])]
      .map(id => new Option(providerName(id), id));
    const forProvider = (id: string) => models.filter(model => model.provider === id);
    const modelOptions = (id: string, selected: string) => {
      const options = forProvider(id).map(model => new Option(model.id, model.id));
      if (selected && !options.some(option => option.value === selected)) {
        const unavailable = new Option(`${selected} (unavailable)`, selected);
        unavailable.disabled = true;
        options.unshift(unavailable);
      }
      return options;
    };
    const thinkingOptions = (supported: string[]) => supported.map(level => new Option(levelLabel(level), level));

    const selectedProvider = primary?.provider ?? defaultProvider;
    const selectedModel = primary?.modelId ?? defaultModel;
    setOptions(orchestrator.provider, [placeholder('Choose a provider'), ...providerOptions(selectedProvider)], selectedProvider || (available.length === 1 ? available[0] : ''));
    const primaryProvider = orchestrator.provider.value;
    const primaryModel = primaryProvider === selectedProvider ? forProvider(primaryProvider).find(model => model.id === selectedModel) : undefined;
    orchestrator.model.disabled = !primaryProvider;
    const shownPrimary = primaryProvider === selectedProvider ? selectedModel : '';
    setOptions(orchestrator.model, [placeholder('Choose a model'), ...modelOptions(primaryProvider, shownPrimary)], shownPrimary);
    orchestrator.thinking.disabled = !primaryModel;
    setOptions(orchestrator.thinking, primaryModel
      ? [new Option('Provider default', ''), ...thinkingOptions(primaryModel.levels)]
      : [placeholder('Select a model first')], primary?.thinking ?? '');
    worker.section.hidden = !primaryModel;
    if (!primaryModel) {
      showNotice(selectedModel ? 'The configured model is unavailable. Choose a model, then save' : 'Choose an orchestrator model, then save');
      return;
    }
    const primaryThinking = orchestrator.thinking.value;

    const inherited = (value: string) => new Option(`${value} (inherited)`, '');
    const selectedWorkerProvider = secondary?.provider ?? (secondary?.modelId ? defaultProvider : '');
    setOptions(worker.provider, [inherited(providerName(primaryProvider)), ...providerOptions(selectedWorkerProvider)], selectedWorkerProvider);
    const workerProvider = worker.provider.value;
    const canInherit = !workerProvider || workerProvider === primaryProvider;
    const selectedWorkerModel = workerProvider === selectedWorkerProvider ? secondary?.modelId ?? '' : '';
    setOptions(worker.model, [canInherit ? inherited(primaryModel.id) : placeholder('Choose a model'),
      ...modelOptions(workerProvider || primaryProvider, selectedWorkerModel)], selectedWorkerModel);
    const workerModel = forProvider(workerProvider || primaryProvider).find(model => model.id === worker.model.value);
    const workerLevels = workerModel?.levels ?? primaryModel.levels;
    const waiting = !workerModel && (!canInherit || Boolean(selectedWorkerModel));
    worker.thinking.disabled = waiting;
    const defaultThinking = !primaryThinking || workerLevels.includes(primaryThinking)
      ? inherited(primaryThinking ? levelLabel(primaryThinking) : 'Provider default') : new Option('Provider default', '');
    const options = waiting ? [placeholder('Select a model first')] : [defaultThinking, ...thinkingOptions(workerLevels)];
    setOptions(worker.thinking, options, secondary?.thinking ?? '');
    showNotice(waiting ? 'Choose a subagent model, then save' : '');
  }

  function onChange(fields: typeof orchestrator, update: (choice: ModelChoice, providerChanged: boolean) => void) {
    for (const select of [fields.provider, fields.model, fields.thinking]) select.addEventListener('change', () => {
      const providerChanged = select === fields.provider;
      update({
        provider: fields.provider.value,
        modelId: providerChanged ? '' : fields.model.value,
        thinking: providerChanged ? '' : fields.thinking.value,
      }, providerChanged);
      renderModels();
    });
  }
  onChange(orchestrator, (choice, providerChanged) => {
    primary = choice;
    if (providerChanged && secondary && !secondary.provider) secondary = { ...secondary, modelId: '' };
  });
  onChange(worker, choice => { secondary = choice; });
  renderImage();
  renderClassifier();
  renderModels();
  savedModels.set(form, { ...modelChoices(form), image: agent.image ?? null, classifier: agent.classifier ?? null });
  // The agent editor removes the general panel for members.
  const admin = Boolean(form.closest('.agent-settings-editor')?.querySelector('[data-agent-tab="general"]'));
  form.append(providerLogin(agent.id, catalog, admin, next => {
    const saved = savedModels.get(form)!;
    const textChanged = textChoicesChanged(modelChoices(form), saved);
    const provider = orchestrator.provider.value;
    const modelId = orchestrator.model.value;
    if (!primary && next.models.some(model => model.provider === provider && model.id === modelId)) {
      primary = { provider, modelId, thinking: orchestrator.thinking.value };
    }
    catalog = next;
    renderImage();
    renderClassifier();
    renderModels();
    if (!textChanged) {
      const { orchestrator, worker } = modelChoices(form);
      if (orchestrator) Object.assign(saved, { orchestrator, worker });
    }
    onCatalogChange(form);
  }));
}

type ModelChoices = {
  orchestrator?: ModelChoice;
  worker?: ModelChoice;
  image?: Settings['agents'][number]['image'] | null;
  classifier?: Settings['agents'][number]['classifier'] | null;
};

function modelChoices(form: HTMLFormElement): ModelChoices {
  const data = new FormData(form);
  const optional: ModelChoices = {};
  for (const name of ['image', 'classifier'] as const) {
    const provider = data.get(`${name}Provider`);
    const modelId = data.get(name);
    if (provider === '') optional[name] = null;
    else if (provider && modelId) optional[name] = { provider: String(provider), modelId: String(modelId) };
  }
  const workerProvider = data.get('workerProvider');
  if (!data.get('orchestrator') || (workerProvider && workerProvider !== data.get('orchestratorProvider') && !data.get('worker')) ||
      form.querySelector<HTMLSelectElement>('select[name="worker"]')?.selectedOptions[0]?.disabled) return optional;
  const choice = (role: string): ModelChoice => ({
    provider: data.get(role) ? String(data.get(`${role}Provider`) || data.get('orchestratorProvider')) : '',
    modelId: String(data.get(role) ?? ''),
    thinking: String(data.get(`${role}Thinking`) ?? ''),
  });
  return { ...optional, orchestrator: choice('orchestrator'), worker: choice('worker') };
}

const savedModels = new WeakMap<HTMLFormElement, ModelChoices>();

function textChoicesChanged(choices: ModelChoices, saved: ModelChoices) {
  return choices.orchestrator !== undefined && (
    JSON.stringify(choices.orchestrator) !== JSON.stringify(saved.orchestrator) ||
    JSON.stringify(choices.worker) !== JSON.stringify(saved.worker)
  );
}

export function changedModelChoices(form: HTMLFormElement): ModelChoices {
  const saved = savedModels.get(form);
  if (!saved) return {};
  const choices = modelChoices(form);
  const { orchestrator, worker } = choices;
  const changed: ModelChoices = textChoicesChanged(choices, saved) ? { orchestrator, worker } : {};
  for (const name of ['image', 'classifier'] as const) {
    const choice = choices[name];
    if (choice !== undefined && (choice?.provider !== saved[name]?.provider || choice?.modelId !== saved[name]?.modelId)) changed[name] = choice;
  }
  return changed;
}

export function saveModelChoices(form: HTMLFormElement, choices: ModelChoices) {
  const saved = savedModels.get(form);
  if (saved) Object.assign(saved, choices);
}

function providerLogin(agentId: string, catalog: ModelCatalog, admin: boolean, onCatalog: (catalog: ModelCatalog) => void) {
  const section = document.createElement('section');
  section.className = 'provider-login';
  const header = document.createElement('div');
  header.className = 'provider-login-header';
  const heading = document.createElement('h3');
  heading.textContent = 'VM-local provider connections';
  const refreshButton = button('Refresh models', () => {
    if (refreshButton.ariaDisabled !== 'true') connect({ method: 'refresh' });
  });
  const refreshStatus = document.createElement('p');
  refreshStatus.className = 'provider-status provider-refresh-status';
  refreshStatus.setAttribute('role', 'status');
  header.append(heading, refreshButton, refreshStatus);
  const connected = document.createElement('p');
  connected.className = 'provider-connected';
  const fields = document.createElement('div');
  fields.className = 'provider-login-fields';
  section.append(header, connected, fields);
  const select = selectField('Provider', '', fields, true);
  const keyField = document.createElement('div');
  const keyLabel = document.createElement('label');
  const password = document.createElement('input');
  keyField.className = 'provider-login-key';
  password.type = 'password';
  password.autocomplete = 'off';
  keyLabel.append('API key', password);

  function button(text: string, action: () => void) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = 'secondary';
    element.textContent = text;
    element.addEventListener('click', action);
    return element;
  }

  function submitOnEnter(input: HTMLInputElement, submit: HTMLButtonElement) {
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      submit.click();
    });
  }

  const keyButton = button('Save key', () => authorize('api_key'));
  const apiButton = button('API key', () => {
    keyField.hidden = false;
    setStatus('');
    updateActions();
    password.focus();
  });
  const oauthButton = button('OAuth', () => authorize('oauth'));
  const disconnectButton = button('Disconnect VM-local credential', () => {
    if (disconnectButton.hidden || disconnectButton.ariaDisabled === 'true') return;
    const provider = catalog.providers.find(item => item.id === select.value)!;
    if (window.confirm(`Disconnect ${provider.name}? This deletes the saved key or sign-in from this VM for all users. It does not revoke the credential at the provider`)) {
      connect({ method: 'disconnect', provider: provider.id, confirmed: true });
    }
  });
  const cancel = button('Cancel', () => finish(''));
  const actions = document.createElement('div');
  actions.className = 'provider-login-actions';
  actions.append(oauthButton, apiButton, cancel);
  if (admin) actions.append(disconnectButton);
  fields.append(actions);
  const status = document.createElement('p');
  status.className = 'provider-status';
  status.setAttribute('role', 'status');
  const auth = document.createElement('div');
  const linkRow = document.createElement('p');
  const link = document.createElement('a');
  const code = document.createElement('code');
  const instructions = document.createElement('p');
  auth.className = 'provider-login-auth';
  auth.hidden = true;
  auth.setAttribute('role', 'status');
  linkRow.className = 'provider-login-code';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  instructions.className = 'provider-auth-note';
  linkRow.append(code, link);
  auth.append(linkRow, instructions);
  keyField.append(keyLabel, keyButton);
  keyField.hidden = true;
  section.append(keyField, status, auth);

  const local = document.createElement('section');
  local.className = 'provider-login';
  const localHeading = document.createElement('h3');
  localHeading.textContent = 'Local OpenAI-compatible endpoint';
  const localFields = document.createElement('div');
  localFields.className = 'model-fields';
  function localInput(label: string, type: 'text' | 'password' | 'checkbox', parent: HTMLElement = localFields) {
    const field = document.createElement('label');
    const input = document.createElement('input');
    input.type = type;
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (type === 'checkbox') {
      field.className = 'choice';
      field.append(input, label);
    } else field.append(label, input);
    parent.append(field);
    return input;
  }
  const baseUrl = localInput('Base URL (include /v1)', 'text');
  baseUrl.inputMode = 'url';
  const localKey = localInput('API key (optional)', 'password');
  const advanced = document.createElement('details');
  const summary = document.createElement('summary');
  const advancedFields = document.createElement('div');
  advanced.className = 'local-provider-advanced';
  summary.textContent = 'Advanced';
  advancedFields.className = 'model-fields';
  advanced.append(summary, local);
  const modelId = localInput('Model ID (skip discovery)', 'text', advancedFields);
  const fallback = localInput('Fallback context length (tokens)', 'text', advancedFields);
  fallback.inputMode = 'numeric';
  fallback.placeholder = '32768';
  const clearKey = localInput('Clear saved key', 'checkbox', local);
  const localActions = document.createElement('div');
  localActions.className = 'provider-login-actions local-provider-actions';
  const saveLocal = button('Save endpoint', () => changeLocal({
    method: 'local-save', baseUrl: baseUrl.value, modelId: modelId.value.trim() || undefined, key: clearKey.checked && !localKey.value.trim() ? null : localKey.value,
    contextWindow: fallback.value.trim() ? Number(fallback.value) : undefined,
  }));
  const removeLocal = button('Remove endpoint', () => {
    if (catalog.local) changeLocal({ method: 'local-remove' });
  });
  const localStatus = document.createElement('p');
  localStatus.className = 'provider-status';
  localStatus.setAttribute('role', 'status');
  localActions.append(saveLocal, removeLocal);
  local.prepend(localHeading, localFields, advancedFields);
  local.append(localActions, localStatus);
  section.append(advanced);
  let socket: WebSocket | undefined;
  let refreshing = false;
  let changingLocal = false;
  let disconnecting = false;
  const prompts = new Map<string, HTMLDivElement>();

  function setStatus(message: string, error = false) {
    const target = changingLocal ? localStatus : refreshing ? refreshStatus : status;
    target.textContent = message;
    target.toggleAttribute('data-error', error);
  }

  function updateActions() {
    const provider = catalog.providers.find(item => item.id === select.value);
    select.disabled = Boolean(socket);
    const signingIn = (Boolean(socket) && !refreshing && !changingLocal && !disconnecting) || !keyField.hidden;
    oauthButton.hidden = signingIn || provider?.oauth === false;
    apiButton.hidden = signingIn || provider?.apiKey === false;
    oauthButton.textContent = provider?.connected ? 'Sign in again (OAuth)' : 'OAuth';
    apiButton.textContent = provider?.connected ? 'Replace API key' : 'API key';
    oauthButton.disabled = apiButton.disabled = !provider || refreshing || disconnecting;
    disconnectButton.hidden = !admin || signingIn || !provider || !legacyBrokerProviders.includes(provider.id);
    disconnectButton.ariaDisabled = String(Boolean(socket) || !provider?.connected);
    cancel.hidden = !signingIn;
    refreshButton.ariaDisabled = String(Boolean(socket) || signingIn);
    modelId.readOnly = baseUrl.readOnly = localKey.readOnly = fallback.readOnly = changingLocal;
    saveLocal.ariaDisabled = String(Boolean(socket));
    removeLocal.ariaDisabled = String(Boolean(socket) || !catalog.local);
    clearKey.disabled = changingLocal || !catalog.local?.hasKey;
    refreshSelect(select);
  }

  function updateProviders() {
    const localProviders = catalog.providers.filter(provider => !isBrokerProvider(provider.id));
    const names = localProviders.filter(provider => provider.connected).map(provider => provider.name);
    connected.textContent = names.length ? 'Connected: ' + names.join(', ') : 'No VM-local providers connected';
    const options = localProviders.filter(provider => provider.apiKey || provider.oauth).map(provider =>
      new Option(provider.connected ? `${provider.name} (connected)` : provider.name, provider.id));
    fields.hidden = !options.length;
    setOptions(select, [placeholder('Choose a provider'), ...options], select.value);
    updateActions();
  }

  function updateLocalFields() {
    baseUrl.value = catalog.local?.baseUrl ?? '';
    modelId.value = catalog.local?.modelId ?? '';
    fallback.value = catalog.local?.contextWindow?.toString() ?? '';
    localKey.placeholder = catalog.local?.hasKey ? 'Saved for this URL' : '';
    clearKey.checked = false;
  }

  function changeLocal(request: LocalProviderRequest) {
    if (socket) return;
    if (request.method === 'local-save' && request.contextWindow !== undefined && !Number.isSafeInteger(request.contextWindow)) {
      localStatus.textContent = 'Enter a whole number for the context length';
      localStatus.setAttribute('data-error', '');
      advanced.open = true;
      fallback.focus();
      return;
    }
    localKey.value = '';
    connect(request);
  }

  function clearPrompt(promptId: string) {
    const field = prompts.get(promptId);
    if (!field) return;
    const input = field.querySelector('input');
    if (input) input.value = '';
    field.remove();
    prompts.delete(promptId);
  }

  function showPrompt(connection: WebSocket, { promptId, prompt }: Extract<ProviderEvent, { status: 'prompt' }>) {
    clearPrompt(promptId);
    setStatus('');
    const promptField = document.createElement('div');
    promptField.className = 'provider-login-prompt';
    prompts.set(promptId, promptField);
    section.append(promptField);

    function reply(answer: string) {
      if (socket !== connection || prompts.get(promptId) !== promptField || connection.readyState !== WebSocket.OPEN) return;
      connection.send(JSON.stringify({ promptId, answer }));
      clearPrompt(promptId);
    }

    const labelId = `provider-prompt-${++nextId}`;
    if (prompt.type === 'select') {
      const title = document.createElement('p');
      const options = document.createElement('div');
      title.id = labelId;
      title.textContent = prompt.message;
      options.className = 'provider-prompt-options';
      options.setAttribute('role', 'group');
      options.setAttribute('aria-labelledby', title.id);
      for (const { id, label, description } of prompt.options) {
        const choice = button(label, () => reply(id));
        if (description) {
          const detail = document.createElement('small');
          detail.textContent = description;
          choice.append(detail);
        }
        options.append(choice);
      }
      promptField.append(title, options);
      options.querySelector('button')?.focus();
      return;
    }

    const row = document.createElement('div');
    const label = document.createElement('label');
    const input = document.createElement('input');
    const submit = button('Continue', () => reply(input.value));
    row.className = 'provider-prompt-input';
    input.type = prompt.type === 'secret' ? 'password' : 'text';
    input.autocomplete = 'off';
    input.autocapitalize = 'off';
    input.spellcheck = false;
    if (prompt.placeholder) input.placeholder = prompt.placeholder;
    label.append(prompt.message, input);
    row.append(label, submit);
    promptField.append(row);
    if (prompt.type === 'manual_code') {
      const note = document.createElement('p');
      note.id = labelId;
      note.className = 'provider-auth-note';
      note.textContent = 'If the final localhost page does not open, copy the full URL from the browser address bar and paste it here';
      input.setAttribute('aria-describedby', note.id);
      promptField.append(note);
    }
    submitOnEnter(input, submit);
    input.focus();
  }

  function showLink(url: string, deviceCode: string, help: string) {
    const destination = URL.canParse(url) ? new URL(url) : null;
    if (destination?.protocol !== 'https:') return finish('Invalid provider sign-in link', true);
    setStatus('');
    link.href = destination.href;
    link.textContent = deviceCode ? 'Enter code on provider website' : 'Open provider sign-in';
    code.textContent = deviceCode;
    code.hidden = !deviceCode;
    instructions.textContent = help;
    auth.hidden = false;
  }

  function finish(message: string, error = false) {
    const connection = socket;
    socket = undefined;
    connection?.close();
    password.value = '';
    keyField.hidden = true;
    auth.hidden = true;
    code.textContent = instructions.textContent = '';
    link.removeAttribute('href');
    for (const promptId of prompts.keys()) clearPrompt(promptId);
    setStatus(message, error);
    refreshing = changingLocal = disconnecting = false;
    updateActions();
  }

  function authorize(method: 'api_key' | 'oauth') {
    const provider = select.value;
    if (socket || !provider) return;
    const key = method === 'api_key' ? password.value.trim() : undefined;
    if (method === 'api_key' && !key) {
      setStatus('Enter an API key', true);
      password.focus();
      return;
    }
    password.value = '';
    connect({ method, provider, key });
  }

  function connect(request: AuthorizationRequest) {
    const { method } = request;
    const refresh = method === 'refresh';
    const local = method === 'local-save' || method === 'local-remove';
    const disconnect = method === 'disconnect';
    const url = new URL(`/authorize/${encodeURIComponent(agentId)}`, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url);
    socket = connection;
    refreshing = refresh;
    changingLocal = local;
    disconnecting = disconnect;
    if (!local) refreshStatus.textContent = '';
    keyField.hidden = true;
    if (!disconnect) setStatus(method === 'local-save' ? 'Saving endpoint…' : local ? 'Removing endpoint…' : refresh ? 'Refreshing models…' : 'Connecting…');
    updateActions();
    const forgetKey = () => { if ('key' in request) delete request.key; };
    connection.addEventListener('open', () => {
      if (socket === connection) connection.send(JSON.stringify(request));
      forgetKey();
    }, { once: true });
    connection.addEventListener('message', event => {
      if (socket !== connection) return;
      const message: ProviderEvent = JSON.parse(event.data);
      switch (message.status) {
        case 'code':
          showLink(message.url, message.code, '');
          break;
        case 'url':
          showLink(message.url, '', message.instructions ?? '');
          break;
        case 'progress':
          setStatus(message.message);
          break;
        case 'prompt':
          showPrompt(connection, message);
          break;
        case 'dismiss':
          clearPrompt(message.promptId);
          break;
        case 'done': {
          if (message.catalog) {
            catalog = message.catalog;
            onCatalog(catalog);
            updateProviders();
            if (local) updateLocalFields();
          } else if (refresh || local || disconnect) {
            finish('No model catalog returned', true);
            break;
          }
          finish(message.message || (disconnect ? 'Saved VM-local credential deleted' : local ? 'Local endpoint updated' : refresh ? 'Models refreshed' : method === 'api_key' ? 'API key saved' : 'Provider connected'));
          break;
        }
        case 'error':
          finish(message.error || (disconnect ? 'Could not delete the saved VM-local credential' : refresh ? 'Model refresh failed' : 'Provider sign-in failed'), true);
          break;
      }
    });
    connection.addEventListener('close', ({ code }) => {
      forgetKey();
      if (socket === connection) finish(code === 4004 ? 'Agent offline' : code === 4003 ? 'Agent unavailable or admin access required'
        : disconnect ? 'Credential disconnection interrupted' : local ? 'Local endpoint change connection closed' : refresh ? 'Model refresh connection closed' : 'Provider connection closed', true);
    });
  }

  select.addEventListener('change', () => finish(''));
  submitOnEnter(password, keyButton);
  for (const input of [baseUrl, localKey, modelId, fallback]) submitOnEnter(input, saveLocal);
  updateLocalFields();
  updateProviders();
  return section;
}
