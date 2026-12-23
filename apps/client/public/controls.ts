import type { ModelCatalog, ModelChoice, ProviderEvent, Settings } from '../../../packages/protocol/index.ts';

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
  search.placeholder = 'Search…';
  search.autocomplete = 'off';
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-expanded', 'true');
  list.className = 'select-options';
  list.id = `${id}-options`;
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
    if (!option) return search.removeAttribute('aria-activedescendant');
    option.setAttribute('data-active', '');
    search.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function choose(index: number) {
    popup.hidePopover();
    trigger.focus();
    if (select.selectedIndex === index) return;
    select.selectedIndex = index;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function filter() {
    const query = search.value.trim().toLowerCase();
    const matches = Array.from(select.options).flatMap((option, index) => {
      if (option.hidden || option.closest('optgroup')?.hidden || !option.label.toLowerCase().includes(query)) return [];
      const item = document.createElement('span');
      item.id = `${id}-option-${index}`;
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
    const first = query || !select.selectedOptions[0]?.hidden ? options[0] : undefined;
    highlight(options.find(item => item.getAttribute('aria-selected') === 'true') ?? first);
  }

  const refresh = () => {
    const selected = select.selectedOptions[0];
    value.textContent = selected?.label ?? 'Select an option';
    trigger.toggleAttribute('data-placeholder', Boolean(selected?.hidden));
    if (!labelIds || labelText) trigger.setAttribute('aria-label', labelText ? `${labelText}: ${value.textContent}` : value.textContent);
    trigger.disabled = select.matches(':disabled');
    if (!isOpen()) return;
    if (trigger.disabled) popup.hidePopover();
    else filter();
  };
  refreshers.set(select, refresh);
  refresh();
  new MutationObserver(refresh).observe(select, { attributeFilter: ['disabled'] });
  select.addEventListener('change', refresh);
  select.addEventListener('invalid', event => {
    event.preventDefault();
    trigger.focus();
  });

  function open() {
    if (select.matches(':disabled') || isOpen()) return;
    search.value = '';
    popup.showPopover();
    position();
    if (!isOpen()) return;
    filter();
    search.focus({ preventScroll: true });
  }
  trigger.addEventListener('click', event => {
    event.preventDefault();
    if (isOpen()) popup.hidePopover();
    else open();
  });
  trigger.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    open();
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
    } else tracking?.abort();
  });
  search.addEventListener('input', event => {
    event.stopPropagation();
    filter();
  });
  search.addEventListener('keydown', event => {
    if (event.isComposing) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        event.preventDefault();
        const options = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]:not([aria-disabled])'));
        const current = active ? options.indexOf(active) : -1;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const next = current < 0 ? (step > 0 ? 0 : options.length - 1) : Math.min(Math.max(current + step, 0), options.length - 1);
        highlight(options[next]);
        break;
      }
      case 'Enter':
        event.preventDefault();
        active?.click();
        break;
      case 'Escape':
        event.preventDefault();
        popup.hidePopover();
        trigger.focus();
        break;
      case 'Tab':
        popup.hidePopover();
        trigger.focus();
        break;
    }
  });
  return trigger;
}

function selectField(labelText: string, name: string, container: HTMLElement) {
  const label = document.createElement('label');
  const select = document.createElement('select');
  select.name = name;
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

export function modelFields(form: HTMLFormElement, agent: Settings['agents'][number], onCatalogChange: (form: HTMLFormElement) => void) {
  let catalog = agent.catalog;
  if (!catalog) return;
  let primary = agent.orchestrator;
  let secondary = agent.worker;
  let imageChoice = agent.image;
  let imageEnabled = Boolean(imageChoice);
  const container = form.querySelector<HTMLElement>('.model-settings')!;
  const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const sections = document.createElement('fieldset');
  const notice = document.createElement('p');
  sections.className = 'model-roles';
  notice.className = 'model-selection-status';
  notice.setAttribute('role', 'status');
  container.replaceChildren(sections, notice);

  function updateSave(message: string) {
    notice.textContent = message;
    save.textContent = !message ? 'Save' : image.section.hidden ? 'Save name and instructions' : 'Save without text models';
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
      provider: selectField('Provider', `${name}Provider`, fields),
      model: selectField('Model', name, fields),
    };
  }
  function textRole(title: string, name: string) {
    const fields = role(title, name, sections);
    return { ...fields, thinking: selectField('Thinking', `${name}Thinking`, fields.fields) };
  }
  const orchestrator = textRole('Orchestrator', 'orchestrator');
  const worker = textRole('Subagents', 'worker');
  const image = role('Image generation', 'image', container);
  image.section.className = 'image-model-settings';
  const imageNotice = document.createElement('p');
  imageNotice.className = 'model-selection-status';
  imageNotice.setAttribute('role', 'status');
  image.section.append(imageNotice);

  function renderImage() {
    const { imageModels = [], providers } = catalog!;
    imageEnabled ||= Boolean(imageModels.length);
    image.section.hidden = image.provider.disabled = !imageEnabled;
    const provider = imageChoice?.provider ?? '';
    const available = new Set(imageModels.map(model => model.provider));
    if (provider) available.add(provider);
    const names = new Map(providers.map(item => [item.id, item.name]));
    setOptions(image.provider, [new Option('None', ''), ...[...available].map(id => new Option(names.get(id) ?? id, id))], provider);

    const modelId = imageChoice?.modelId ?? '';
    const options = imageModels.filter(model => model.provider === provider).map(model => new Option(model.modelId, model.modelId));
    if (modelId && !options.some(option => option.value === modelId)) {
      const unavailable = new Option(`${modelId} (unavailable)`, modelId);
      unavailable.disabled = true;
      options.unshift(unavailable);
    }
    image.model.disabled = !provider;
    setOptions(image.model, [placeholder(provider ? 'Choose a model' : 'No image model'), ...options], modelId);
    imageNotice.textContent = provider && !modelId ? 'Choose an image model, then save' : '';
  }
  image.provider.addEventListener('change', () => {
    imageChoice = image.provider.value ? { provider: image.provider.value, modelId: '' } : undefined;
    renderImage();
  });
  image.model.addEventListener('change', () => {
    imageChoice = { provider: image.provider.value, modelId: image.model.value };
    renderImage();
  });

  function renderModels() {
    const { provider: defaultProvider, defaultModel, providers, models } = catalog!;
    sections.hidden = sections.disabled = !models.length;
    if (!models.length) {
      updateSave(providers.some(provider => provider.connected) ? 'No models available' : 'Connect a provider to choose a model');
      return;
    }
    const names = new Map(providers.map(provider => [provider.id, provider.name]));
    const available = [...new Set(models.map(model => model.provider))];
    const providerName = (id: string) => names.get(id) ?? id;
    const providerOptions = () => available.map(id => new Option(providerName(id), id));
    const forProvider = (id: string) => models.filter(model => model.provider === id);
    const modelOptions = (id: string) => forProvider(id).map(model => new Option(model.id, model.id));
    const thinkingOptions = (supported: string[]) => supported.map(level => new Option(levelLabel(level), level));

    const selectedProvider = primary?.provider ?? defaultProvider;
    const selectedModel = primary?.modelId ?? defaultModel;
    setOptions(orchestrator.provider, [placeholder('Choose a provider'), ...providerOptions()], selectedProvider || (available.length === 1 ? available[0] : ''));
    const primaryProvider = orchestrator.provider.value;
    const primaryModel = primaryProvider === selectedProvider ? forProvider(primaryProvider).find(model => model.id === selectedModel) : undefined;
    orchestrator.model.disabled = !primaryProvider;
    setOptions(orchestrator.model, [placeholder('Choose a model'), ...modelOptions(primaryProvider)], primaryModel?.id ?? '');
    orchestrator.thinking.disabled = !primaryModel;
    setOptions(orchestrator.thinking, primaryModel
      ? [new Option('Provider default', ''), ...thinkingOptions(primaryModel.levels)]
      : [placeholder('Select a model first')], primary?.thinking ?? '');
    worker.section.hidden = !primaryModel;
    if (!primaryModel) {
      updateSave(selectedModel ? 'The configured model is unavailable. Choose a model, then save' : 'Choose an orchestrator model, then save');
      return;
    }
    const primaryThinking = orchestrator.thinking.value;

    const inherited = (value: string) => new Option(`${value} (inherited)`, '');
    const selectedWorkerProvider = secondary?.provider ?? (secondary?.modelId ? defaultProvider : '');
    setOptions(worker.provider, [inherited(providerName(primaryProvider)), ...providerOptions()], selectedWorkerProvider);
    const workerProvider = worker.provider.value;
    const canInherit = !workerProvider || workerProvider === primaryProvider;
    setOptions(worker.model, [canInherit ? inherited(primaryModel.id) : placeholder('Choose a model'), ...modelOptions(workerProvider || primaryProvider)],
      workerProvider === selectedWorkerProvider ? secondary?.modelId ?? '' : '');
    const workerModel = forProvider(workerProvider || primaryProvider).find(model => model.id === worker.model.value);
    const workerLevels = workerModel?.levels ?? primaryModel.levels;
    const waiting = !canInherit && !workerModel;
    worker.thinking.disabled = waiting;
    const options = waiting ? [placeholder('Select a model first')] : thinkingOptions(workerLevels);
    if (!waiting && (!primaryThinking || workerLevels.includes(primaryThinking))) options.unshift(inherited(primaryThinking ? levelLabel(primaryThinking) : 'Provider default'));
    if (!options.length) options.push(new Option('Not supported', ''));
    setOptions(worker.thinking, options, secondary?.thinking ?? '');
    updateSave(waiting ? 'Choose a subagent model, then save' : '');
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
  renderModels();
  savedModels.set(form, { ...modelChoices(new FormData(form)), image: agent.image ?? null });
  if (catalog.providers.length) form.append(providerLogin(agent.id, catalog, next => {
    const saved = savedModels.get(form)!;
    const textChanged = textChoicesChanged(modelChoices(new FormData(form)), saved);
    const provider = orchestrator.provider.value;
    const modelId = orchestrator.model.value;
    if (!primary && next.models.some(model => model.provider === provider && model.id === modelId)) {
      primary = { provider, modelId, thinking: orchestrator.thinking.value };
    }
    catalog = next;
    renderImage();
    renderModels();
    if (!textChanged) {
      const { orchestrator, worker } = modelChoices(new FormData(form));
      if (orchestrator) Object.assign(saved, { orchestrator, worker });
    }
    onCatalogChange(form);
  }));
}

type ModelChoices = {
  orchestrator?: ModelChoice;
  worker?: ModelChoice;
  image?: Settings['agents'][number]['image'] | null;
};

export function modelChoices(data: FormData): ModelChoices {
  const provider = data.get('imageProvider');
  const modelId = data.get('image');
  const image = provider === '' ? { image: null } : provider && modelId ? { image: { provider: String(provider), modelId: String(modelId) } } : {};
  const workerProvider = data.get('workerProvider');
  if (!data.get('orchestrator') || (workerProvider && workerProvider !== data.get('orchestratorProvider') && !data.get('worker'))) return image;
  const choice = (role: string): ModelChoice => ({
    provider: data.get(role) ? String(data.get(`${role}Provider`) || data.get('orchestratorProvider')) : '',
    modelId: String(data.get(role) ?? ''),
    thinking: String(data.get(`${role}Thinking`) ?? ''),
  });
  return { ...image, orchestrator: choice('orchestrator'), worker: choice('worker') };
}

const savedModels = new WeakMap<HTMLFormElement, ModelChoices>();

function textChoicesChanged(choices: ModelChoices, saved: ModelChoices) {
  return choices.orchestrator !== undefined && (
    JSON.stringify(choices.orchestrator) !== JSON.stringify(saved.orchestrator) ||
    JSON.stringify(choices.worker) !== JSON.stringify(saved.worker)
  );
}

export function modelChoicesChanged(form: HTMLFormElement) {
  const saved = savedModels.get(form);
  if (!saved) return false;
  const choices = modelChoices(new FormData(form));
  const { image } = choices;
  return textChoicesChanged(choices, saved) || (image !== undefined && (
    image?.provider !== saved.image?.provider || image?.modelId !== saved.image?.modelId
  ));
}

export function saveModelChoices(form: HTMLFormElement, choices: ModelChoices) {
  const saved = savedModels.get(form);
  if (saved) Object.assign(saved, choices);
}

function providerLogin(agentId: string, catalog: ModelCatalog, onCatalog: (catalog: ModelCatalog) => void) {
  const section = document.createElement('section');
  section.className = 'provider-login';
  const header = document.createElement('div');
  header.className = 'provider-login-header';
  const heading = document.createElement('h3');
  heading.textContent = 'Provider connections';
  const refreshButton = button('Refresh models', () => authorize('refresh'));
  const refreshStatus = document.createElement('p');
  refreshStatus.className = 'provider-status provider-refresh-status';
  refreshStatus.setAttribute('role', 'status');
  header.append(heading, refreshButton, refreshStatus);
  const connected = document.createElement('p');
  connected.className = 'provider-connected';
  const fields = document.createElement('div');
  fields.className = 'provider-login-fields';
  section.append(header, connected, fields);
  const select = selectField('Provider', '', fields);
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
  const cancel = button('Cancel', () => finish(''));
  const actions = document.createElement('div');
  actions.className = 'provider-login-actions';
  actions.append(oauthButton, apiButton, cancel);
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
  let socket: WebSocket | undefined;
  let refreshing = false;
  const prompts = new Map<string, HTMLDivElement>();

  function setStatus(message: string, error = false) {
    const target = refreshing ? refreshStatus : status;
    target.textContent = message;
    target.toggleAttribute('data-error', error);
  }

  function updateActions() {
    const provider = catalog.providers.find(item => item.id === select.value);
    select.disabled = Boolean(socket);
    const signingIn = (Boolean(socket) && !refreshing) || !keyField.hidden;
    oauthButton.hidden = signingIn || provider?.oauth === false;
    apiButton.hidden = signingIn || provider?.apiKey === false;
    oauthButton.textContent = provider?.connected ? 'Sign in again (OAuth)' : 'OAuth';
    apiButton.textContent = provider?.connected ? 'Replace API key' : 'API key';
    oauthButton.disabled = apiButton.disabled = !provider || refreshing;
    cancel.hidden = !signingIn;
    refreshButton.ariaDisabled = String(Boolean(socket) || signingIn || !catalog.providers.some(item => item.connected));
    refreshSelect(select);
  }

  function updateProviders() {
    const names = catalog.providers.filter(provider => provider.connected).map(provider => provider.name);
    connected.textContent = names.length ? 'Connected: ' + names.join(', ') : 'No providers connected';
    const options = catalog.providers.filter(provider => provider.apiKey || provider.oauth).map(provider =>
      new Option(provider.connected ? `${provider.name} (connected)` : provider.name, provider.id));
    fields.hidden = !options.length;
    setOptions(select, [placeholder('Choose a provider'), ...options], select.value);
    updateActions();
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
    refreshing = false;
    updateActions();
  }

  function authorize(method: 'api_key' | 'oauth' | 'refresh') {
    const provider = select.value;
    const refresh = method === 'refresh';
    if (socket || (refresh ? refreshButton.ariaDisabled === 'true' : !provider)) return;
    let key = method === 'api_key' ? password.value.trim() : undefined;
    if (method === 'api_key' && !key) {
      setStatus('Enter an API key', true);
      password.focus();
      return;
    }
    password.value = '';
    const url = new URL(`/authorize/${encodeURIComponent(agentId)}`, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const connection = new WebSocket(url);
    socket = connection;
    refreshing = refresh;
    refreshStatus.textContent = '';
    keyField.hidden = true;
    setStatus(refresh ? 'Refreshing models…' : 'Connecting…');
    updateActions();
    connection.addEventListener('open', () => {
      if (socket === connection) connection.send(JSON.stringify(refresh ? { method } : { provider, method, key }));
      key = undefined;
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
          } else if (refresh) {
            finish('No model catalog returned', true);
            break;
          }
          finish(message.message || (refresh ? 'Models refreshed' : method === 'api_key' ? 'API key saved' : 'Provider connected'));
          break;
        }
        case 'error':
          finish(message.error || (refresh ? 'Model refresh failed' : 'Provider sign-in failed'), true);
          break;
      }
    });
    connection.addEventListener('close', () => {
      key = undefined;
      if (socket === connection) finish(refresh ? 'Model refresh connection closed' : 'Provider connection closed', true);
    });
  }

  select.addEventListener('change', () => finish(''));
  submitOnEnter(password, keyButton);
  updateProviders();
  return section;
}
