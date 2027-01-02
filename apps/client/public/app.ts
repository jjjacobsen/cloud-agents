import { changedModelChoices, enhanceSelect, modelFields, refreshSelect } from './controls.ts';
import { completionAlert, initNotifications, setupNotifications } from './notifications.ts';
import { openChatTerminal, syncChatTerminals } from './terminal.ts';
import { clearProviders, setupProviders, setupProviderUsage } from './providers.ts';
import { clearPeople, refreshPeopleDevices, setupPeople, type UserDevice } from './people.ts';
import { setupResources } from './resources.ts';
import { appendFeedback, openFeedback } from './feedback.ts';
import { openViewer } from './viewer.ts';
import { setupKeybindings, bindingFor } from './keybindings.ts';
import { setupVoice, showVoiceSettings } from './voice.ts';
import { renderMarkdown, type MarkdownImage } from './markdown.ts';
import { closeBackups, setupBackups } from './backups.ts';
import { setupBackupSchedule } from './backup-schedule.ts';
import { setupRuns, renderRun } from './runs.ts';
import { openAutomation, resetAutomations, setupAgentAutomations, setupAutomations, setupManualThreads, syncAutomationAccess } from './automations.ts';
import { setupSystem } from './system.ts';
import type { PendingProvisioning } from '../../../packages/protocol/provisioning.ts';
import { setupSidebar, type ListState } from './sidebar.ts';
import { setupGitHub } from './github.ts';
import { setupCopy } from './copy.ts';
import { setupScroll } from './scroll.ts';
import { setupHosts, setupMachine, setupProvisioning } from './provisioning.ts';
import { setupMcp } from './mcp.ts';
import { setupSkills } from './skills.ts';
import { setupEnvironment } from './environment.ts';
import { setupAttachments, clipboardImages, closeImagePreview, deleteImages, encodeImages, generatedImages, imageLimit, renderMessageImages, sameImages, saveImages, setupDraftImages, visionBytes, type DraftImage } from './images.ts';
import { preparePhotos } from './photos.ts';
import { attachmentLimit, visionLimit } from '../../../packages/protocol/media.ts';
import type { Agent, AgentLayout, AutomationThread, HistoryPage, View, ClientMessage, ServerMessage, Settings, WorkspaceRequest, WorkspaceInfo } from '../../../packages/protocol/index.ts';

type Device = UserDevice & { person: string; admin: boolean; agents: string[]; publicOrigin?: string };
type AgentInstructions = { id: string; name: string; instructions: string };
type Chat = Agent & { thread?: string };
type ChatLocation = Pick<Chat, 'slug' | 'thread'>;
type Submission = Omit<ClientMessage, 'author' | 'images'> & { feedback?: true; newThread?: true; recipient?: string; images?: DraftImage[] };
type Outbox = { newThread?: true; recipient?: string; options?: Submission['options']; draft: string; images: DraftImage[]; pending: Submission[]; error: string };
type Message = View['messages'][number];
type TimelineMessage = Message & { toolCalls?: Message[] };
type ReadingPosition = { id: string; entryId?: number; offset: number };
type RecentChat = { agent: string; view: View };

const pairScreen = document.querySelector<HTMLElement>('#pair-screen')!;
const pairForm = document.querySelector<HTMLFormElement>('#pair-form')!;
const pairCode = document.querySelector<HTMLInputElement>('#pair-code')!;
const pairName = document.querySelector<HTMLInputElement>('#pair-name')!;
const pairSubmit = document.querySelector<HTMLButtonElement>('#pair-submit')!;
const pairError = document.querySelector('#pair-error')!;
const sidebar = document.querySelector<HTMLElement>('#sidebar')!;
const conversation = document.querySelector<HTMLElement>('#conversation')!;
const openSettings = document.querySelector<HTMLButtonElement>('#open-settings')!;
const settingsPage = document.querySelector<HTMLElement>('#settings')!;
const settingsBack = document.querySelector<HTMLButtonElement>('#settings-back')!;
const settingsTitle = document.querySelector<HTMLElement>('#settings-title')!;
const settingsNav = document.querySelector<HTMLElement>('#settings-nav')!;
const settingsButtons = settingsNav.querySelectorAll<HTMLButtonElement>('button[data-route]');
const agentSettingsListPath = '/settings/agents';
const agentSettingsBack = document.querySelector<HTMLButtonElement>('#agent-settings-back')!;
const agentSettingsNav = document.querySelector<HTMLElement>('#agent-settings-nav')!;
const agentTabs = [...agentSettingsNav.querySelectorAll<HTMLButtonElement>('button[data-tab]')];
const agentSettingsTitle = document.querySelector<HTMLElement>('#agents-title')!;
const agentOverview = document.querySelector<HTMLElement>('#settings-agent-overview')!;
const agentSettingsList = document.querySelector<HTMLElement>('#settings-agent-list')!;
const settingsAgentNotFound = document.querySelector<HTMLElement>('#settings-agent-not-found')!;
const settingsContent = document.querySelector<HTMLElement>('#settings-content')!;
const settingsPanels = settingsContent.querySelectorAll<HTMLElement>('[data-section]');
const resources = setupResources();
const settingsStatus = document.querySelector<HTMLElement>('#settings-status')!;
const globalForm = settingsPage.querySelector<HTMLFormElement>('[data-scope="global"]')!;
const machine = document.querySelector<HTMLElement>('#machine')!;
const agentEditors = document.querySelector('#agent-editors')!;
const agentEditor = document.querySelector<HTMLTemplateElement>('#agent-editor')!;
const agentRows = new Map<string, HTMLLIElement>();
const editors = new Map<string, HTMLElement>();
const initializedAgentTabs = new WeakSet<HTMLElement>();
const noSettingsAgents = document.querySelector<HTMLElement>('#no-settings-agents')!;
const deviceRow = document.querySelector<HTMLTemplateElement>('#device-row')!;
const usersError = document.querySelector('#users-error')!;
const memberSections = new Set(['users', 'agents', 'instructions', 'automations', 'providers', 'usage', 'voice', 'keybindings', 'notifications']);
const instructionsList = document.querySelector('#instructions-list')!;
const instructionsTemplate = document.querySelector<HTMLTemplateElement>('#instructions-form')!;
const instructionsStatus = document.querySelector<HTMLElement>('#instructions-status')!;
const instructionRows = new Map<string, ReturnType<typeof createInstructionRow>>();
let memberAgentIds: Set<string> | undefined;
let instructionsLoad = 0;
const inviteDevice = document.querySelector<HTMLDetailsElement>('#invite-device')!;
const inviteForm = document.querySelector<HTMLFormElement>('#invite-form')!;
const inviteOptions = document.querySelector<HTMLElement>('#invite-options')!;
const inviteType = document.querySelector<HTMLSelectElement>('#invite-type')!;
enhanceSelect(inviteType);
const inviteEmail = document.querySelector<HTMLInputElement>('#invite-email')!;
const inviteOwnEmail = document.querySelector<HTMLInputElement>('#invite-own-email')!;
const inviteOwn = document.querySelector<HTMLInputElement>('#invite-own')!;
const inviteOwnAccess = document.querySelector<HTMLElement>('#invite-own-access')!;
const inviteAdmin = document.querySelector<HTMLInputElement>('#invite-admin')!;
const inviteAgents = document.querySelector<HTMLFieldSetElement>('#invite-agents')!;
const inviteAgentList = document.querySelector('#invite-agent-list')!;
const noInviteAgents = document.querySelector<HTMLElement>('#no-invite-agents')!;
const inviteSubmit = document.querySelector<HTMLButtonElement>('#invite-submit')!;
const inviteError = document.querySelector('#invite-error')!;
const inviteResult = document.querySelector<HTMLElement>('#invite-result')!;
const inviteOwnResult = document.querySelector<HTMLElement>('#invite-own-result')!;
const inviteUrl = document.querySelector<HTMLInputElement>('#invite-url')!;
const copyInvite = document.querySelector<HTMLButtonElement>('#copy-invite')!;
const inviteCodeField = document.querySelector<HTMLElement>('#invite-code-field')!;
const inviteCode = document.querySelector<HTMLInputElement>('#invite-code')!;
const copyInviteCode = document.querySelector<HTMLButtonElement>('#copy-invite-code')!;
const inviteExpires = document.querySelector('#invite-expires')!;
const inviteQr = document.querySelector<HTMLCanvasElement>('#invite-qr')!;
const agentSidebar = setupSidebar(agentPath, body => api('/api/agent-groups', body));
const home = document.querySelector<HTMLElement>('#home')!;
const accessSignIn = document.querySelector<HTMLElement>('#access-sign-in')!;
const retrySession = document.querySelector<HTMLButtonElement>('#retry-session')!;
const threadHeader = document.querySelector<HTMLElement>('#thread-header')!;
const threadBack = threadHeader.querySelector<HTMLButtonElement>('#thread-back')!;
const threadTitle = threadHeader.querySelector('h1')!;
const threadTime = threadHeader.querySelector('time')!;
const threadError = document.querySelector<HTMLElement>('#thread-error')!;
const threadCard = document.querySelector<HTMLTemplateElement>('#thread-card')!;
const threadDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const context = document.querySelector<HTMLElement>('#context')!;
const modelInfo = document.querySelector<HTMLElement>('#model-info')!;
const git = document.querySelector<HTMLElement>('#git')!;
const timeline = document.querySelector<HTMLElement>('#timeline')!;
const scroll = setupScroll(timeline);
const earlier = document.querySelector<HTMLButtonElement>('#load-history')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const emptyAvatar = document.querySelector('#empty-avatar')!;
const emptyName = document.querySelector('#empty-name')!;
const messages = document.querySelector('#messages')!;
const activityTemplate = document.querySelector<HTMLTemplateElement>('#activity-template')!;
const queue = document.querySelector<HTMLDetailsElement>('#queue')!;
const queueSummary = queue.querySelector('summary')!;
const queueCount = document.querySelector('#queue-count')!;
const queuedPrompts = document.querySelector('#queued-prompts')!;
const typing = document.querySelector('#typing')!;
const compacting = document.querySelector<HTMLElement>('#compacting')!;
const composer = document.querySelector<HTMLFormElement>('#composer')!;
const draftImages = document.querySelector<HTMLElement>('#draft-images')!;
const prompt = document.querySelector<HTMLTextAreaElement>('#prompt')!;
const send = document.querySelector<HTMLButtonElement>('#send')!;
const feedback = document.querySelector('#feedback')!;
const preview = document.querySelector<HTMLDialogElement>('.instruction-preview')!;
preview.querySelector('button')!.addEventListener('click', () => preview.close());

let agents: Agent[] = [];
let grantable = new Set<string>();
let agentLayout: AgentLayout | undefined;
let pendingJobs: PendingProvisioning[] = [];
const getAgentLayout = () => agentLayout;
let listState: ListState | undefined = 'connecting';
let selected: Chat | undefined;
let currentDevice: Device | undefined;

let settingsSection: string | undefined;
let agentSettingsRoute = '';
type AgentModels = Omit<Settings['agents'][number], 'instructions'>;
type SettingsData = Settings | { agents: AgentModels[] };
type DirectoryMessage =
  | { type: 'catalog'; agent: string; catalog?: AgentModels['catalog'] }
  | { type: 'agents'; agents: Agent[]; pending?: PendingProvisioning[]; grantable?: string[]; completed?: string; message?: string; thread?: string; slug?: string; layout?: AgentLayout };
const catalogUpdates = new Map<string, AgentModels['catalog']>();
let settings: SettingsData | undefined;
let loadingSettings = false;
let savingSettings = false;
let creatingInvite = false;
let inviteRevision = 0;
let stopDirectory: (() => void) | undefined;
let stopLive: (() => void) | undefined;
let live: WebSocket | undefined;
let liveView: View | undefined;
let view: View | undefined;
let timelineMessages: TimelineMessage[] = [];
const recentChats = new Map<string, RecentChat>();
const readingPositions = new Map<string, ReadingPosition>();
let cacheableAgents = new Set<string>();
let previewChat: RecentChat | undefined;
let previewScrollTop = 0;
let historyRestore: AbortController | undefined;
const outboxes = new Map<string, Outbox>();
const attaching = new WeakSet<Outbox>();
let outbox = loadOutbox();
let sending = Promise.resolve();
const renderDraftImages = setupDraftImages(draftImages, id => {
  const focused = draftImages.contains(document.activeElement);
  const removed = outbox.images.filter(image => image.id === id);
  outbox.images = outbox.images.filter(image => image.id !== id);
  outbox.error = '';
  saveOutbox();
  void deleteImages(removed);
  updateDraftImages();
  if (focused) prompt.focus({ preventScroll: true });
}, (id, checked) => {
  outbox.images.find(image => image.id === id)!.sendOriginal = checked;
  outbox.error = '';
  saveOutbox();
  updateDraftImages();
});
let voiceBusy = false;
const voice = setupVoice(prompt, send, {
  captureDraft: captureVoiceDraft,
  returnToAgent: key => {
    const [id, ...thread] = key.split(':');
    const agent = agents.find(agent => agent.id === id);
    if (agent) navigate(chatPath({ ...agent, thread: thread.join(':') || undefined }));
  },
  onBusy(busy) {
    voiceBusy = busy;
    updateSend();
  },
});

const more = document.querySelector<HTMLButtonElement>('#more-actions')!;
const actions = document.querySelector<HTMLElement>('#chat-actions')!;
const appsButton = document.querySelector<HTMLButtonElement>('#open-apps')!;
const appsDialog = document.querySelector<HTMLDialogElement>('#apps-dialog')!;
const appsList = appsDialog.querySelector('ul')!;
const appsStatus = appsDialog.querySelector<HTMLElement>('[role="status"]')!;
let appsRequest: AbortController | undefined;
appsDialog.addEventListener('close', () => {
  if (!appsDialog.open) {
    appsRequest?.abort();
    appsList.replaceChildren();
  }
});
appsButton.onclick = async () => {
  const id = selected?.id;
  if (!currentDevice || !id || !/^[a-z0-9-]{1,32}$/.test(id) || conversation.hidden ||
      !agents.some(agent => agent.id === id) || appsDialog.open) return;
  appsRequest?.abort();
  const request = appsRequest = new AbortController();
  appsList.replaceChildren();
  appsStatus.textContent = 'Loading apps…';
  appsStatus.hidden = false;
  appsDialog.scrollTop = 0;
  more.focus({ preventScroll: true });
  appsDialog.showModal();
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
    const response = await fetch(`/api/apps/${id}`, { cache: 'no-store', redirect: 'manual', signal });
    if (!response.ok) throw new Error();
    const { apps } = await response.json();
    if (!appsDialog.open || request.signal.aborted) return;
    if (!Array.isArray(apps)) throw new Error();
    for (const name of apps) {
      if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(name)) continue;
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = `/apps/${id}/${name}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = name;
      item.append(link);
      appsList.append(item);
    }
    appsStatus.hidden = appsList.childElementCount > 0;
    appsStatus.textContent = appsStatus.hidden ? '' : 'No apps';
  } catch {
    if (appsDialog.open && !request.signal.aborted) appsStatus.textContent = 'Could not load apps';
  }
};
const feedbackButton = document.querySelector<HTMLButtonElement>('#open-feedback')!;
function feedbackAgent() {
  const agent = selected;
  if (currentDevice && agent && !agent.thread && agents.some(({ id }) => id === agent.id)) return agent;
}
feedbackButton.onclick = () => {
  const agent = feedbackAgent();
  const device = currentDevice;
  if (!agent || !device || voiceBusy) return;
  const dialog = openFeedback(agent, (text, submit) => {
    if (!text || currentDevice?.id !== device.id || feedbackAgent()?.id !== agent.id) return;
    if (submit && live?.readyState === WebSocket.OPEN && liveView && !liveView.modelRequired) {
      const request: Submission = { type: 'submit', id: crypto.randomUUID(), text, feedback: true };
      outbox.pending.push(request);
      saveOutbox();
      renderFeedback();
      sendSubmission(request, live);
    } else {
      prompt.value = appendFeedback(prompt.value, text);
      saveOutbox();
      resizePrompt();
      updateSend();
      prompt.focus();
    }
  }, device.id);
  chatDialog = dialog;
  dialog.addEventListener('close', () => { if (chatDialog === dialog) chatDialog = undefined; }, { once: true });
};
const agentSettingsButton = document.querySelector<HTMLButtonElement>('#open-agent-settings')!;
agentSettingsButton.onclick = () => {
  if (currentDevice && selected && !conversation.hidden) {
    navigate(agentSettingsPath(selected.id, currentDevice.admin ? 'general' : 'models', selected));
  }
};
const newThreadButton = document.querySelector<HTMLButtonElement>('#new-chat-thread')!;
newThreadButton.onclick = () => {
  if (!selected || selected.thread || conversation.hidden) return;
  const agent = { ...selected, thread: crypto.randomUUID() };
  const state = loadOutbox(agent);
  state.newThread = true;
  saveOutbox(agent, state);
  navigate(chatPath(agent));
  if (matchMedia('(pointer: fine)').matches) prompt.focus({ preventScroll: true });
};
const automationButton = document.querySelector<HTMLButtonElement>('#new-chat-automation')!;
const automationDialog = document.querySelector<HTMLDialogElement>('#automation-dialog')!;
automationButton.onclick = () => {
  if (currentDevice && selected && !conversation.hidden) openAutomation(automationDialog, selected, more);
};
const terminalButton = document.querySelector<HTMLButtonElement>('#open-terminal')!;
const browserButton = document.querySelector<HTMLButtonElement>('#open-browser')!;
const deviceButton = document.querySelector<HTMLButtonElement>('#open-device')!;
function placeActions() {
  const rect = more.getBoundingClientRect();
  actions.style.right = Math.max(8, innerWidth - rect.right) + 'px';
  actions.style.bottom = innerHeight - rect.top + 8 + 'px';
}
actions.addEventListener('beforetoggle', placeActions);
window.addEventListener('resize', () => { if (actions.matches(':popover-open')) placeActions(); });
actions.addEventListener('click', event => {
  if ((event.target as Element).closest('button')) actions.hidePopover();
}, true);
let chatDialog: HTMLDialogElement | undefined;
function openTool(kind: 'terminal' | 'browser' | 'device') {
  if (!selected) return;
  const { id, name } = selected;
  if (kind === 'terminal') return openChatTerminal(id, name);
  chatDialog = openViewer(id, name, kind);
  chatDialog.addEventListener('close', () => { chatDialog = undefined; }, { once: true });
}
terminalButton.onclick = () => openTool('terminal');
browserButton.onclick = () => openTool('browser');
deviceButton.onclick = () => openTool('device');

const updateAttachments = setupAttachments(composer, prompt, attachFiles);
const runs = setupRuns(prompt, (options, recipient) => {
  outbox.options = options;
  outbox.recipient = recipient;
  updateSend();
  saveOutbox();
}, () => selected?.thread ? [] : agents.filter(agent => agent.id !== selected?.id));

function agentPath(agent: Pick<Agent, 'slug'>) {
  return `/c/${encodeURIComponent(agent.slug)}`;
}

function chatKey(chat: Chat) {
  return chat.thread ? `${chat.id}:${chat.thread}` : chat.id;
}

function chatPath(chat: ChatLocation) {
  return agentPath(chat) + (chat.thread ? `?thread=${encodeURIComponent(chat.thread)}` : '');
}

function livePath(chat: Chat, state: Outbox) {
  return `/live/${encodeURIComponent(chat.id)}` + (chat.thread && !state.newThread ? `?thread=${encodeURIComponent(chat.thread)}` : '');
}

function historyPath(chat: Chat, before: number, tools?: number) {
  const params = new URLSearchParams();
  if (tools !== undefined) params.set('tools', String(tools));
  if (chat.thread) params.set('thread', chat.thread);
  return `/api/history/${encodeURIComponent(chat.id)}/${before}` + (params.size ? `?${params}` : '');
}

function outboxKey(chat: Chat) {
  return `cloud-agents-outbox:${chatKey(chat)}`;
}

function loadOutbox(chat?: Chat): Outbox {
  const existing = chat && outboxes.get(chatKey(chat));
  if (existing) return existing;
  const saved = chat && sessionStorage.getItem(outboxKey(chat));
  const state: Outbox = saved ? JSON.parse(saved) : { draft: '', images: [], pending: [], error: '' };
  state.images ??= [];
  if (chat) outboxes.set(chatKey(chat), state);
  return state;
}

function saveOutbox(agent = selected!, state = outbox) {
  if (state === outbox) state.draft = prompt.value;
  const key = outboxKey(agent);
  if (state.newThread || state.recipient || state.options || state.draft || state.images.length || state.pending.length || state.error) {
    sessionStorage.setItem(key, JSON.stringify(state));
  }
  else sessionStorage.removeItem(key);
}

function captureVoiceDraft() {
  const agent = selected!;
  const state = outbox;
  const device = currentDevice;
  const cursor = prompt.selectionEnd;
  const prefix = prompt.value.slice(0, cursor);
  const suffix = prompt.value.slice(cursor);
  return {
    agentId: chatKey(agent),
    insert(text: string, sendNow: boolean) {
      if (currentDevice !== device || outboxes.get(chatKey(agent)) !== state || !agents.some(item => item.id === agent.id)) return;
      const loaded = outbox === state;
      const draft = loaded ? prompt.value : state.draft;
      // Keep the cursor anchored if either side still matches. Otherwise append without replacing edits.
      const index = draft.startsWith(prefix) ? cursor : draft.endsWith(suffix) ? draft.length - suffix.length : draft.length;
      const before = /\S/.test(draft.charAt(index - 1)) && /\S/.test(text.charAt(0)) ? ' ' : '';
      const after = /\S/.test(draft.charAt(index)) && /\S/.test(text.slice(-1)) ? ' ' : '';
      const insertion = before + text + after;
      if (loaded) {
        const atCursor = prompt.selectionStart === index && prompt.selectionEnd === index;
        prompt.setRangeText(insertion, index, index, atCursor ? 'end' : 'preserve');
        resizePrompt();
        updateSend();
        if (document.hasFocus() && !conversation.hidden && matchMedia('(pointer: fine)').matches &&
            (document.activeElement === document.body || document.activeElement?.matches('.voice-control'))) prompt.focus({ preventScroll: true });
      } else {
        state.draft = draft.slice(0, index) + insertion + draft.slice(index);
      }
      saveOutbox(agent, state);
      if (sendNow) submitDraft(agent, state);
    },
  };
}

function renderAgent() {
  const name = selected?.name ?? '';
  const initial = name.charAt(0).toUpperCase();
  emptyName.textContent = name;
  emptyAvatar.textContent = initial;
  for (const row of messages.querySelectorAll('.assistant')) {
    row.querySelector('.avatar')!.textContent = initial;
    row.querySelector('h2')!.textContent = name;
  }
  if (!selected) return;
  threadBack.dataset.route = agentPath(selected);
  for (const card of messages.querySelectorAll<HTMLAnchorElement>('.thread-card')) {
    card.href = chatPath({ ...selected, thread: card.dataset.thread });
  }
}

function updateThreadTime(time: HTMLTimeElement, started: number) {
  const date = new Date(started);
  time.dateTime = date.toISOString();
  time.textContent = threadDate.format(date);
}

function renderThreadHeader(thread?: AutomationThread) {
  threadHeader.hidden = !selected?.thread;
  threadTitle.textContent = thread?.name ?? (outbox.newThread ? 'New thread' : 'Thread');
  threadTitle.title = threadTitle.textContent;
  threadTime.hidden = !thread;
  if (thread) updateThreadTime(threadTime, thread.started);
}

// Always measure against the compact row, even after the draft gets the full width.
const promptMeasure = document.querySelector<HTMLElement>('#prompt-measure')!;
function resizePrompt() {
  const value = prompt.value;
  const newline = value.includes('\n');
  promptMeasure.textContent = newline ? '' : value;
  const wrapped = newline || promptMeasure.scrollWidth > promptMeasure.clientWidth;
  prompt.parentElement!.classList.toggle('multiline', wrapped || Boolean(outbox.images.length));
  if (!CSS.supports('field-sizing', 'content')) {
    prompt.style.height = 'auto';
    prompt.style.height = `${prompt.scrollHeight}px`;
  }
}
new ResizeObserver(resizePrompt).observe(promptMeasure);

function activeRun() {
  const run = liveView?.run;
  if (run?.status === 'running' || run?.status === 'finishing') return run;
}

function updateSend() {
  const connected = Boolean(liveView) && live?.readyState === WebSocket.OPEN;
  const draft = Boolean(prompt.value.trim() || outbox.images.length);
  const stop = connected && !voiceBusy && !draft && Boolean(activeRun());
  const type = stop ? 'button' : 'submit';
  if (send.type !== type) {
    send.type = type;
    send.title = stop ? 'Stop' : 'Send';
    send.setAttribute('aria-label', send.title);
  }
  const preparing = attaching.has(outbox);
  feedbackButton.disabled = !connected || voiceBusy;
  updateAttachments(prompt.disabled || voiceBusy || preparing, preparing);
  send.disabled = !connected || !stop &&
    ((!voice.recording && (!draft || voiceBusy)) || liveView?.modelRequired || preparing ||
      Boolean(outbox.newThread && outbox.pending.length) || Boolean(imageLimit(outbox.images)));
}

function renderFeedback() {
  const error = outbox.error || imageLimit(outbox.images);
  feedback.toggleAttribute('data-error', Boolean(error));
  feedback.textContent = error || (outbox.pending.length ? `Awaiting confirmation (${outbox.pending.length})` : '');
}

function updateDraftImages() {
  renderDraftImages(outbox.images);
  resizePrompt();
  renderFeedback();
  updateSend();
}

function groupLiveTools(source: Message[]) {
  const rows: TimelineMessage[] = [];
  for (const message of source) {
    const previous = rows.at(-1);
    if (message.groupable && message.entryId === undefined && (previous?.groupable || previous?.toolGroup)) {
      if (previous.toolCalls) previous.toolCalls.push(message);
      else rows[rows.length - 1] = { ...previous, toolCalls: previous.toolGroup ? [message] : [previous, message] };
    } else rows.push(message);
  }
  return rows;
}

function renderMessage(message: TimelineMessage) {
  // Keep one timeline child per display row, even when it has a receipt.
  const group = document.createElement('div');
  group.className = 'message-group';
  if (message.thread) {
    group.append(threadCard.content.cloneNode(true));
    return group;
  }
  const row = document.createElement('article');
  const avatar = document.createElement('span');
  const content = document.createElement('div');
  row.className = `message ${message.role}`;
  avatar.className = message.role === 'assistant' ? 'avatar agent-avatar' : 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  const author = message.role === 'user' ? message.author ?? 'User' : selected!.name;
  avatar.textContent = message.role === 'tool' ? '›_' : Array.from(author)[0]?.toUpperCase() ?? '';
  content.className = 'message-content';
  if (message.activity) {
    row.classList.add('worker');
    const activity = activityTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
    content.append(activity);
  } else if (message.role === 'tool') {
    if (!message.toolGroup && !message.toolCalls) content.append(renderTool());
  } else {
    const heading = document.createElement('h2');
    const text = document.createElement('div');
    heading.textContent = author;
    text.className = message.role === 'user' ? 'message-text' : 'message-text markdown';
    content.append(heading, text);
  }
  row.append(avatar, content);
  group.append(row);
  return group;
}

function renderTool() {
  const details = document.createElement('details');
  details.className = 'tool-details';
  details.innerHTML = '<summary><span class="tool-name"></span><code class="tool-preview"></code></summary><div class="tool-body"><pre class="tool-output tool-command" hidden></pre><pre class="tool-output tool-result"></pre></div>';
  return details;
}

function toolHeading(message: Message) {
  const newline = message.text.indexOf('\n');
  const title = newline === -1 ? message.text : message.text.slice(0, newline);
  const colon = title.indexOf(':');
  const name = colon === -1 ? title : title.slice(0, colon);
  const status = colon === -1 ? '' : title.slice(colon + 1).trim();
  return { newline, name, status };
}

function updateTool(details: Element, message: Message, previous?: Message) {
  if (message.text === previous?.text && message.bash?.command === previous?.bash?.command &&
      message.bash?.label === previous?.bash?.label && message.truncated === previous?.truncated) return;
  const { newline, name, status } = toolHeading(message);
  const output = newline === -1 ? '' : message.text.slice(newline + 1)
    .replace(/^<harness>\r?\n(\[(?:info|warn|error)\][\s\S]*?)\r?\n<\/harness>$/gm, '$1');
  const preview = output.trim().replace(/\r?\n[\s\S]*/, '…');
  details.querySelector('.tool-name')!.textContent = name;
  const label = message.bash?.label ?? (name === 'bash' ? 'Shell command' : preview);
  details.querySelector('.tool-preview')!.textContent = [label, status, message.truncated && 'Output truncated'].filter(Boolean).join(' · ');
  const command = details.querySelector<HTMLElement>('.tool-command')!;
  command.hidden = !message.bash;
  if (message.bash?.command !== previous?.bash?.command) command.textContent = message.bash?.command ?? '';
  details.querySelector('.tool-result')!.textContent = preview ? output : status || 'No output';
}

const toolGroups = new WeakMap<Element, (message: TimelineMessage) => void>();

function setupToolGroup(content: Element, chat: Chat, previous?: Message) {
  const details = document.createElement('details');
  details.className = 'tool-details';
  details.innerHTML = '<summary><span class="tool-name"></span><span class="tool-preview"></span></summary><div class="tool-group-items"><span class="tool-loading" role="status" hidden>Loading…</span><button type="button" hidden>Retry loading tool calls</button></div>';
  const summary = details.querySelector('summary')!;
  const title = summary.querySelector('.tool-name')!;
  const label = summary.querySelector('.tool-preview')!;
  const items = details.querySelector('.tool-group-items')!;
  const loading = details.querySelector<HTMLElement>('.tool-loading')!;
  const retry = details.querySelector('button')!;
  const calls = new Map<string, { node: HTMLDetailsElement; message: Message; settlesBy?: number }>();
  // Keep the first call open when it becomes part of a group.
  const first = content.querySelector<HTMLDetailsElement>('.tool-details[open]');
  const focused = content.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  details.open = Boolean(first);
  if (first) {
    loading.before(first);
    calls.set(previous!.id, { node: first, message: previous! });
  }
  content.replaceChildren(details);
  if (focused) (focused.isConnected ? focused : summary).focus({ preventScroll: true });

  let row: TimelineMessage;
  let loadedThrough: number | undefined;
  let lastLoaded: Element | undefined;
  let pending = false;

  function updateCall(message: Message) {
    const previous = calls.get(message.id);
    const node = previous?.node ?? renderTool();
    updateTool(node, message, previous?.message);
    if (!sameImages(previous?.message.images, message.images)) renderMessageImages(node.querySelector('.tool-body')!, chat.id, message.images);
    if (message.entryId === undefined) calls.set(message.id, { node, message });
    else calls.delete(message.id);
    return node;
  }

  function placeCall(node: Element, before: Element) {
    if (node === before) return;
    const focused = node.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
    items.insertBefore(node, before);
    focused?.focus({ preventScroll: true });
  }

  function addCommitted(message: Message) {
    const node = updateCall(message);
    placeCall(node, lastLoaded?.nextElementSibling ?? items.firstElementChild!);
    lastLoaded = node;
    loadedThrough = message.entryId;
  }

  function removeCall(id: string, node: Element) {
    if (node.contains(document.activeElement)) summary.focus({ preventScroll: true });
    node.remove();
    calls.delete(id);
  }

  function removeSettled() {
    if (loadedThrough === undefined) return;
    for (const [id, call] of calls) {
      if (call.settlesBy !== undefined && loadedThrough >= call.settlesBy) removeCall(id, call.node);
    }
  }

  async function load() {
    const end = row.toolGroup?.lastEntry;
    if (end === undefined || !details.isConnected || !details.open || pending || !retry.hidden) return;
    const from = loadedThrough === undefined ? row.entryId! : loadedThrough + 1;
    if (from > end) return;
    pending = true;
    loading.hidden = Boolean(lastLoaded) || calls.size > 0;
    const page = await api<HistoryPage>(historyPath(chat, end + 1, from)).catch(() => undefined);
    if (!details.isConnected) return;
    pending = false;
    loading.hidden = true;
    if (!page?.messages.length) {
      retry.hidden = false;
      return;
    }
    for (const message of page.messages) addCommitted(message);
    removeSettled();
    scroll.update();
    void load();
  }

  function showCalls() {
    if (!details.open) return;
    const inline = row.toolCalls ?? [];
    if (loadedThrough === undefined && inline[0]?.entryId !== undefined) addCommitted(inline[0]);
    let before: Element = loading;
    for (let index = inline.length - 1; index >= 0; index--) {
      const message = inline[index];
      if (message.entryId !== undefined) continue;
      const node = updateCall(message);
      if (node.nextElementSibling !== before) placeCall(node, before);
      before = node;
    }
    void load();
  }
  details.addEventListener('toggle', showCalls);
  retry.addEventListener('click', () => {
    summary.focus({ preventScroll: true });
    retry.hidden = true;
    void load();
  });
  return (message: TimelineMessage) => {
    const inline = message.toolCalls ?? [];
    const active = inline.findLast(call => call.entryId === undefined && toolHeading(call).status === 'running') ??
      inline.findLast(call => call.entryId === undefined);
    const count = (message.toolGroup?.count ?? 0) + inline.length;
    const heading = `${count} tool calls`;
    const activity = active ? `· ${active.bash?.label ?? toolHeading(active).name} · ${toolHeading(active).status}` : '';
    if (title.textContent !== heading) title.textContent = heading;
    if (label.textContent !== activity) label.textContent = activity;

    // Keep visible live calls in place until their committed details arrive by ID.
    const end = message.toolGroup?.lastEntry;
    for (const [id, call] of calls) {
      if (call.message.entryId !== undefined || inline.some(item => item.id === id)) continue;
      if (end !== row?.toolGroup?.lastEntry) call.settlesBy ??= end;
      if (call.settlesBy === undefined) removeCall(id, call.node);
    }
    row = message;
    removeSettled();
    showCalls();
  };
}

function renderAttachments(group: Element, message: Message, agentId: string) {
  const content = group.querySelector(message.role === 'tool' ? '.tool-body, .activity-body' : '.message-content')!;
  renderMessageImages(content, agentId, message.images);
}

const runningWorkerTimers = new Map<Element, number>();
let workerTick = 0;

function workerElapsed(start: number, end: number) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function tickWorkers() {
  const now = Date.now();
  for (const [timer, start] of runningWorkerTimers) {
    if (!timer.isConnected) {
      runningWorkerTimers.delete(timer);
      continue;
    }
    const elapsed = workerElapsed(start, now);
    if (timer.textContent !== elapsed) timer.textContent = elapsed;
  }
  if (!runningWorkerTimers.size) {
    window.clearInterval(workerTick);
    workerTick = 0;
  }
}

function activityParts(status: string, detail: string) {
  if (status === 'running') return { tools: detail, result: '' };
  const separator = detail.indexOf('\n\n');
  if (separator !== -1) {
    const tools = detail.slice(0, separator);
    const result = detail.slice(separator + 2);
    // The runner prefixes final summaries with completed tools, if any.
    if (tools.split('\n').every(line => /^\S+: (done|failed)$/.test(line)) ||
        (status === 'failed' && result === 'Subagent stopped before returning a summary')) return { tools, result };
  }
  return { tools: '', result: detail };
}

function updateMessage(group: Element, message: TimelineMessage, image: MarkdownImage, previous?: TimelineMessage) {
  const thread = message.thread;
  if (thread) {
    const card = group.querySelector<HTMLAnchorElement>('.thread-card')!;
    if (thread.id !== previous?.thread?.id) {
      card.dataset.thread = thread.id;
      card.href = chatPath({ ...selected!, thread: thread.id });
    }
    if (thread.name !== previous?.thread?.name) {
      const name = card.querySelector<HTMLElement>('strong')!;
      name.textContent = name.title = thread.name;
    }
    if (thread.started !== previous?.thread?.started) updateThreadTime(card.querySelector('time')!, thread.started);
    if (thread.status !== previous?.thread?.status) card.querySelector('.thread-status')!.textContent = thread.status;
    return;
  }
  if (message.run || previous?.run) renderRun(group, message.run);
  const row = group.firstElementChild!;
  if (message.role !== 'tool') {
    const text = row.querySelector<HTMLElement>('.message-text')!;
    if (message.role === 'assistant') {
      if (message.text !== previous?.text || message.text.includes('![')) renderMarkdown(text, message.text, image);
    } else if (message.text !== previous?.text) text.textContent = message.text;
    return;
  }
  const info = message.activity;
  if (!info) {
    if (message.toolGroup || message.toolCalls) {
      const content = row.querySelector('.message-content')!;
      let update = toolGroups.get(content);
      if (!update) {
        update = setupToolGroup(content, selected!, previous);
        toolGroups.set(content, update);
      }
      update(message);
    } else updateTool(row, message, previous);
    return;
  }
  const previousInfo = previous?.activity;
  const activity = row.querySelector<HTMLElement>('.activity')!;
  const model = info.model;
  const metadata = activity.querySelector('.activity-model')!;
  metadata.textContent = model ? `${model.modelId} · ${model.thinking}` : '';
  metadata.setAttribute('data-provider', model?.provider ?? '');
  activity.querySelector('.activity-model-full')!.textContent = model ? `(${model.provider}) ${model.modelId} · Thinking: ${model.thinking}` : '';
  if (info.status !== previousInfo?.status) {
    activity.dataset.status = info.status;
    activity.querySelector('.activity-status')!.textContent = info.status;
  }
  if (info.startedAt !== previousInfo?.startedAt || info.endedAt !== previousInfo?.endedAt || info.status !== previousInfo?.status) {
    const timer = activity.querySelector('.activity-elapsed')!;
    const end = info.status === 'running' ? Date.now() : info.endedAt;
    timer.textContent = info.startedAt !== undefined && end !== undefined ? workerElapsed(info.startedAt, end) : '';
    if (info.status === 'running' && info.startedAt !== undefined) {
      runningWorkerTimers.set(timer, info.startedAt);
      if (!workerTick) workerTick = window.setInterval(tickWorkers, 1000);
    } else {
      runningWorkerTimers.delete(timer);
    }
  }
  if (info.task !== previousInfo?.task || info.label !== previousInfo?.label) {
    const title = info.label ?? info.task.split('\n', 1)[0];
    activity.querySelector('.activity-title')!.textContent = title ? 'Subagent · ' + title : 'Subagent';
    activity.querySelector('.activity-label')!.textContent = info.label ?? '';
    renderMarkdown(activity.querySelector<HTMLElement>('.activity-task')!, info.task);
  }
  if (info.detail !== previousInfo?.detail || info.tools !== previousInfo?.tools || info.status !== previousInfo?.status) {
    const { tools, result } = info.tools === undefined ? activityParts(info.status, info.detail) : { tools: info.tools, result: info.detail };
    const output = activity.querySelector<HTMLElement>('.activity-tools')!;
    const summary = activity.querySelector<HTMLElement>('.activity-detail')!;
    output.hidden = activity.querySelector<HTMLElement>('.activity-tools-heading')!.hidden = !tools;
    summary.hidden = activity.querySelector<HTMLElement>('.activity-result-heading')!.hidden = !result;
    output.textContent = tools;
    renderMarkdown(summary, result);
  }
}

function renderMetadata(next: View) {
  if (next.thread?.name !== view?.thread?.name || next.thread?.started !== view?.thread?.started) renderThreadHeader(next.thread);
  compacting.hidden = !live || !next.compacting;
  if (git.textContent !== (next.gitStatus ?? '')) {
    git.textContent = next.gitStatus ?? '';
    git.title = next.gitStatus ? `${next.gitStatus}\n${git.dataset.legend}` : '';
  }
  if (view && next.modelRequired === view.modelRequired && JSON.stringify(next.context) === JSON.stringify(view.context)) return;
  modelInfo.title = '';
  if (next.modelRequired) {
    context.textContent = '';
    if (currentDevice && selected) {
      const link = document.createElement('a');
      link.href = agentSettingsPath(selected.id, 'models', selected);
      link.textContent = 'Set model';
      modelInfo.replaceChildren('Model not set · ', link);
    } else modelInfo.textContent = 'Model not set';
  } else if (next.context) {
    const { usedTokens, contextWindow, provider, modelId, thinking } = next.context;
    const limit = contextWindow % 1000 === 0 ? `${contextWindow / 1000}k` : contextWindow.toLocaleString();
    context.textContent = `${usedTokens.toLocaleString()}/${limit}`;
    context.dataset.warning = String(usedTokens >= 100000);
    modelInfo.textContent = modelInfo.title = `(${provider}) ${modelId} · ${thinking}`;
  } else context.textContent = modelInfo.textContent = '';
}

let frame = 0;
let latest: View | undefined;

earlier.addEventListener('click', async () => {
  const before = view?.firstEntry;
  const socket = live;
  if (!selected || !socket || !before) return;
  earlier.disabled = true;
  earlier.textContent = 'Loading…';
  try {
    const page = await api<HistoryPage>(historyPath(selected, before));
    if (socket !== live || view?.firstEntry !== before) return;
    const anchor = messages.firstElementChild;
    const top = anchor?.getBoundingClientRect().top;
    const fragment = document.createDocumentFragment();
    const generated = generatedImages(selected.id);
    for (const message of page.messages) {
      generated.add(message);
      const group = renderMessage(message);
      updateMessage(group, message, generated.render);
      if (!message.thread && message.images) renderAttachments(group, message, selected.id);
      fragment.append(group);
    }
    // An earlier tool result can resolve an image in an already visible reply.
    if (generated.hasImages) {
      for (const [index, message] of timelineMessages.entries()) {
        generated.add(message);
        if (message.role === 'assistant' && !message.thread && message.text.includes('![')) {
          renderMarkdown(messages.children[index].querySelector<HTMLElement>('.message-text')!, message.text, generated.render);
        }
      }
    }
    messages.prepend(fragment);
    timelineMessages = [...page.messages, ...timelineMessages];
    view = { ...view, ...page, messages: [...page.messages, ...view.messages] };
    earlier.hidden = !page.hasEarlier;
    empty.hidden = true;
    earlier.textContent = 'Load earlier messages';
    if (anchor && top !== undefined) timeline.scrollTop += anchor.getBoundingClientRect().top - top;
    scroll.update();
  } catch {
    if (socket === live) earlier.textContent = 'Retry loading earlier messages';
  } finally {
    if (socket === live) earlier.disabled = false;
  }
});

function readingPosition(): ReadingPosition | undefined {
  if (conversation.hidden || scroll.isFollowing()) return;
  const top = timeline.getBoundingClientRect().top;
  for (const [index, row] of Array.from(messages.children).entries()) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > top) {
      const { id, entryId } = timelineMessages[index];
      return { id, entryId, offset: rect.top - top };
    }
  }
}

function matchesPosition(row: Message, position: ReadingPosition) {
  return row.id === position.id || position.entryId !== undefined && row.entryId !== undefined &&
    row.entryId <= position.entryId && position.entryId <= (row.toolGroup?.lastEntry ?? row.entryId);
}

function currentReadingPosition() {
  if (selected && (!view || previewChat && timeline.scrollTop === previewScrollTop)) return readingPositions.get(chatKey(selected));
  return readingPosition();
}

function rememberChat(chat: Chat) {
  if (conversation.hidden || !cacheableAgents.has(chat.id) || outbox.newThread) return;
  const key = chatKey(chat);
  const position = currentReadingPosition();
  if (position) readingPositions.set(key, position);
  else readingPositions.delete(key);
  if (previewChat || !view || live?.readyState !== WebSocket.OPEN) return;

  // Keep a contiguous window near the reader, or the latest rows when following.
  // Image references are URLs by ID, not image bytes or detached DOM nodes.
  const rows = view.messages;
  const anchor = position ? rows.findIndex(row => matchesPosition(row, position)) : -1;
  const limit = 256 * 1024;
  let budget = limit;
  let end = anchor === -1 ? rows.length : anchor;
  while (end < rows.length && end < anchor + 50) {
    const size = JSON.stringify(rows[end]).length;
    if (size > budget || end > anchor && size > budget - limit / 2) break;
    budget -= size;
    end++;
  }
  let start = end;
  while (start > 0 && end - start < 100) {
    const size = JSON.stringify(rows[start - 1]).length;
    if (size > budget) break;
    budget -= size;
    start--;
  }
  const { thread, status, context, modelRequired, gitStatus } = view;
  const snapshot: View = { thread, status, context, modelRequired, gitStatus, queue: [],
    messages: rows.slice(start, end).filter(row => row.role !== 'tool' || row.entryId !== undefined),
    firstEntry: rows[start]?.entryId, hasEarlier: start > 0 || view.hasEarlier };
  recentChats.delete(key);
  recentChats.set(key, { agent: chat.id, view: snapshot });
  if (recentChats.size > 5) recentChats.delete(recentChats.keys().next().value!);
}

function renderQueue(next: View) {
  if (next.queue.length === view?.queue.length && next.queue.every((text, index) => text === view?.queue[index] && next.queueIds?.[index] === view?.queueIds?.[index])) return;

  const focused = queue.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  const previous = Array.from(queuedPrompts.children);
  const keyed = new Map<string, Element>();
  view?.queueIds?.forEach((id, index) => { if (id) keyed.set(id, previous[index]); });
  const rows = next.queue.map((text, index) => {
    const id = next.queueIds?.[index];
    let item = id ? keyed.get(id) : view?.queueIds?.[index] ? undefined : previous[index];
    if (!item) {
      item = document.createElement('li');
      const row = document.createElement('div');
      row.append(document.createElement('span'));
      if (id) {
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', () => {
          if (live?.readyState === WebSocket.OPEN) live.send(JSON.stringify({ type: 'control', id, action: 'cancel' }));
        });
        row.append(cancel);
      }
      item.append(row);
    }
    const label = item.querySelector('span')!;
    const value = text || 'Image message';
    if (label.textContent !== value) label.textContent = value;
    return item;
  });
  const retained = new Set(rows);
  for (const item of previous) if (!retained.has(item)) item.remove();
  rows.forEach((item, index) => {
    if (queuedPrompts.children[index] !== item) queuedPrompts.insertBefore(item, queuedPrompts.children[index] ?? null);
  });
  const count = String(rows.length);
  if (queueCount.textContent !== count) {
    queueCount.textContent = count;
    queueSummary.setAttribute('aria-label', `${count} queued ${rows.length === 1 ? 'prompt' : 'prompts'}`);
  }
  queue.hidden = !rows.length;
  if (queue.hidden) queue.open = false;
  if (focused && (queue.hidden || document.activeElement !== focused)) {
    (queue.hidden ? more : focused.isConnected ? focused : queueSummary).focus({ preventScroll: true });
  }
}

function overlaps(previous: View, start: number) {
  return previous.messages.some(row => row.entryId !== undefined && row.entryId >= start);
}

function retainEarlier(previous: View, next: View) {
  const start = next.firstEntry;
  if (!next.hasEarlier || start === undefined || !overlaps(previous, start)) return next;
  const prior = previous.messages.filter(row => row.entryId !== undefined && row.entryId < start).map(row => {
    const update = row.thread && next.threadUpdates?.findLast(item => item.thread.id === row.thread!.id);
    return update ? { ...row, ...update } : row;
  });
  return prior.length ? { ...next, firstEntry: prior[0].entryId, hasEarlier: previous.hasEarlier, messages: [...prior, ...next.messages] } : next;
}

function retainsPosition(start: number, position: ReadingPosition) {
  return view && overlaps(view, start) && view.messages.some(row => matchesPosition(row, position));
}

async function restoreEarlier(next: View, socket: WebSocket, position: ReadingPosition, before: number) {
  const controller = historyRestore = new AbortController();
  const chat = selected!;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  const pages: HistoryPage[] = [];
  try {
    // A bounded preview can end before the new snapshot. Fill the gap before replacing it.
    do {
      const page = await api<HistoryPage>(historyPath(chat, before), undefined, signal);
      pages.push(page);
      if (!page.hasEarlier || !page.firstEntry) break;
      before = page.firstEntry;
    } while (pages.length < 10 && !signal.aborted && before > position.entryId! && !retainsPosition(before, position));
  } catch {
    // Leave history paging available if the automatic restore cannot finish.
  }
  if (historyRestore !== controller) return;
  historyRestore = undefined;
  const fresh = latest!;
  latest = undefined;
  const oldest = !controller.signal.aborted && pages.at(-1);
  const restored = oldest ? { ...next, firstEntry: oldest.firstEntry ?? before, hasEarlier: oldest.hasEarlier,
    messages: [...pages.reverse().flatMap(page => page.messages), ...next.messages] } : next;
  renderLive(fresh, socket, currentReadingPosition(), fresh === next ? restored : retainEarlier(restored, fresh));
}

function scheduleView(next: View, socket: WebSocket) {
  if (latest?.threadUpdates) next = { ...next, threadUpdates: [...latest.threadUpdates, ...next.threadUpdates ?? []] };
  latest = next;
  if (!frame && !historyRestore) frame = requestAnimationFrame(() => {
    frame = 0;
    const fresh = latest!;
    const position = liveView ? undefined : currentReadingPosition();
    const start = fresh.firstEntry;
    if (position?.entryId !== undefined && fresh.hasEarlier && start !== undefined && start > position.entryId && !retainsPosition(start, position)) {
      void restoreEarlier(fresh, socket, position, start);
      return;
    }
    latest = undefined;
    renderLive(fresh, socket, position);
  });
}

function renderLive(next: View, socket: WebSocket, position?: ReadingPosition, displayed = next) {
  if (live !== socket) return;
  const retry = !liveView;
  liveView = next;
  previewChat = undefined;
  threadError.hidden = true;
  if (retry) {
    earlier.disabled = false;
    earlier.textContent = 'Load earlier messages';
  }
  renderView(displayed, position, retry);
}

function renderView(next: View, position?: ReadingPosition, reconciling = false) {
  // Retain rows the reader has scrolled back to. Drop old rows in batches when following live output.
  if (view && (position || !scroll.isFollowing() || timelineMessages.length < 100 || earlier.disabled)) next = retainEarlier(view, next);
  earlier.hidden = !next.hasEarlier;
  renderMetadata(next);
  // Most streamed frames change only the last row.
  const generated = generatedImages(selected!.id);
  const rows = groupLiveTools(next.messages);
  let first = 0;
  while (first < rows.length) {
    const a = timelineMessages[first];
    const b = rows[first];
    if (!a || a.id !== b.id || a.text !== b.text || a.author !== b.author || !sameImages(a.images, b.images) ||
        a.role !== b.role || a.bash?.command !== b.bash?.command || a.bash?.label !== b.bash?.label || a.truncated !== b.truncated ||
        a.toolCalls || b.toolCalls || a.toolGroup?.lastEntry !== b.toolGroup?.lastEntry || a.toolGroup && a.entryId !== b.entryId ||
        a.thread?.id !== b.thread?.id || a.thread?.name !== b.thread?.name || a.thread?.started !== b.thread?.started || a.thread?.status !== b.thread?.status ||
        (a.run || b.run) && JSON.stringify(a.run) !== JSON.stringify(b.run) ||
        (a.activity || b.activity) && JSON.stringify(a.activity) !== JSON.stringify(b.activity)) break;
    generated.add(b);
    first++;
  }
  const groups = new Map<string, { message: TimelineMessage; group: Element }[]>();
  const keys = new Set(rows.slice(first).map(message => message.id));
  const liveAnchors = new Map<string, string>();
  for (let index = first; index < timelineMessages.length; index++) {
    const message = timelineMessages[index];
    const list = groups.get(message.id) ?? [];
    list.push({ message, group: messages.children[index] });
    groups.set(message.id, list);
    // The first committed result of a parallel round can come from any live call.
    if (message.entryId === undefined && message.groupable && !keys.has(message.id)) {
      for (const call of message.toolCalls ?? [message]) liveAnchors.set(call.id, message.id);
    }
  }
  function takeLiveGroup(message: TimelineMessage) {
    for (const call of [message, ...(message.toolCalls ?? [])]) {
      const anchor = liveAnchors.get(call.id);
      const previous = anchor === undefined ? undefined : groups.get(anchor)?.shift();
      if (previous) return previous;
    }
  }
  for (let index = first; index < rows.length; index++) {
    const message = rows[index];
    const grouped = message.toolGroup || message.toolCalls;
    const previous = groups.get(message.id)?.shift() ?? (grouped ? takeLiveGroup(message) : undefined);
    const reuse = previous && previous.message.role === message.role && previous.message.author === message.author &&
      Boolean(previous.message.thread) === Boolean(message.thread) && Boolean(previous.message.activity) === Boolean(message.activity) &&
      (!previous.message.toolCalls || grouped) &&
      (!previous.message.toolGroup || message.toolGroup && previous.message.entryId === message.entryId &&
        previous.message.toolGroup.lastEntry <= message.toolGroup.lastEntry);
    const group = reuse ? previous.group : renderMessage(message);
    generated.add(message);
    updateMessage(group, message, generated.render, reuse ? previous.message : undefined);
    if (!message.thread && !grouped && !sameImages(reuse ? previous.message.images : undefined, message.images)) {
      renderAttachments(group, message, selected!.id);
    }
    if (messages.children[index] !== group) {
      const focused = group.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
      messages.insertBefore(group, messages.children[index] ?? null);
      focused?.focus({ preventScroll: true });
    }
  }
  while (messages.childElementCount > rows.length) messages.lastElementChild!.remove();
  const contentChanged = first < rows.length || rows.length !== timelineMessages.length;
  timelineMessages = rows;
  empty.hidden = next.messages.length > 0 || Boolean(next.hasEarlier) || next.status === 'running';

  renderQueue(next);
  const last = next.messages.at(-1);
  const previous = view?.messages.at(-1);
  // The runner appends live text without an entry ID, then commits it with the same message ID.
  const response = live && last?.role === 'assistant' && !last.thread &&
    (last.entryId === undefined || previous?.id === last.id && previous.entryId === undefined)
    ? messages.lastElementChild : null;
  const initial = !view;
  view = next;
  updateSend();
  if (initial || contentChanged || reconciling) scroll.followResponse(response, initial || reconciling && !position);
  if (position) {
    const index = rows.findIndex(message => matchesPosition(message, position));
    if (index !== -1) scroll.restore(messages.children[index], position.offset);
    else if (reconciling) scroll.followResponse(response, true);
  }
  markFinishedRead();
}

function connect(path: string, receive: (data: string, socket: WebSocket) => void, disconnected: (code: number) => void) {
  const url = new URL(path, location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  let socket: WebSocket;
  let stopped = false;
  let retry: number | undefined;
  let retryDelay = 400;

  function open() {
    if (stopped) return;
    const connection = new WebSocket(url);
    socket = connection;
    connection.onopen = () => { retryDelay = 400; };
    connection.onmessage = event => {
      if (!stopped) receive(event.data, connection);
    };
    connection.onclose = event => {
      if (stopped) return;
      if (event.code === 4001) {
        showPairing('Pair this device again');
        return;
      }
      disconnected(event.code);
      if (stopped || event.code === 4003) return;
      retry = window.setTimeout(open, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5000);
    };
  }

  open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    socket.close();
  };
}

let lastTyping = -Infinity;
let typingTimeout: number | undefined;

function stopTyping() {
  clearTimeout(typingTimeout);
  if (lastTyping !== -Infinity && live?.readyState === WebSocket.OPEN) {
    live.send(JSON.stringify({ type: 'typing', active: false }));
  }
  lastTyping = -Infinity;
}

function updateTyping() {
  if (outbox.newThread || !prompt.value.trim() || live?.readyState !== WebSocket.OPEN) return stopTyping();
  const now = performance.now();
  if (now - lastTyping > 2000) {
    live.send(JSON.stringify({ type: 'typing', active: true }));
    lastTyping = now;
  }
  clearTimeout(typingTimeout);
  typingTimeout = window.setTimeout(stopTyping, 4000);
}

function completeSubmission(id: string, error?: string, agent = selected!, state = outbox) {
  const index = state.pending.findIndex(request => request.id === id);
  if (index < 0) return;
  const [request] = state.pending.splice(index, 1);
  if (error !== undefined) {
    if (request.feedback) {
      state.draft = appendFeedback(state.draft, request.text);
      if (state === outbox) prompt.value = state.draft;
    } else if (!state.draft) {
      state.draft = request.text;
      state.options = request.options;
      state.recipient = request.recipient;
      if (state === outbox) {
        prompt.value = state.draft;
        runs.restore(state.options, state.recipient);
      }
    } else if (request.newThread && request.text) {
      const prefix = request.text + '\n\n';
      if (state === outbox) prompt.setRangeText(prefix, 0, 0, 'preserve');
      state.draft = prefix + state.draft;
    }
    state.images.unshift(...request.images ?? []);
    state.error = error;
  } else {
    if (request.newThread) state.newThread = undefined;
    void deleteImages(request.images ?? []);
  }
  saveOutbox(agent, state);
  if (state === outbox) {
    if (request.newThread && error === undefined) connectChat(selected!);
    updateDraftImages();
  }
}

function sendSubmission(request: Submission, socket: WebSocket, agent = selected!, state = outbox) {
  const ready = () => outboxes.get(chatKey(agent)) === state && socket.readyState === WebSocket.OPEN && state.pending.includes(request);
  sending = sending.then(async () => {
    if (!ready()) return;
    const { images, feedback: _, ...submission } = request;
    let pictures;
    try {
      pictures = images?.length ? await encodeImages(images) : undefined;
    } catch {
      if (ready()) completeSubmission(request.id, 'Could not read attachments', agent, state);
      return;
    }
    if (!ready()) return;
    socket.send(JSON.stringify({ ...submission, images: pictures }));
    // A broken connection can still look open. Reconnect to replay the same submission ID.
    setTimeout(() => {
      if (socket === live && ready() && !socket.bufferedAmount) socket.close();
    }, pictures ? 120_000 : 15_000);
  });
}

function disconnectLive() {
  live = undefined;
  liveView = undefined;
  cancelAnimationFrame(frame);
  frame = 0;
  latest = undefined;
  historyRestore?.abort();
  historyRestore = undefined;
  stopTyping();
  typing.textContent = '';
  earlier.disabled = true;
  compacting.hidden = true;
  updateSend();
}

function chatView(message: Extract<ServerMessage, { type: 'view' }>, agent: Chat, state: Outbox): View | undefined {
  if (!state.newThread) return message.view.thread?.id === agent.thread ? message.view : undefined;
  if (!message.supportsThreads || message.view.thread) return;
  // An unsent thread has no runner view. Only borrow readiness and model settings from the agent.
  const { modelRequired, context, gitStatus } = message.view;
  return { status: 'idle', messages: [], queue: [], modelRequired, context: context && { ...context, usedTokens: 0 }, gitStatus };
}

function receiveLive(data: string, socket: WebSocket) {
  const message: ServerMessage | { type: 'typing'; names: string[] } = JSON.parse(data);
  switch (message.type) {
    case 'typing': {
      if (outbox.newThread) return;
      const names = message.names;
      typing.textContent = !names.length ? '' : names.length === 1 ? `${names[0]} is typing…`
        : names.length === 2 ? `${names[0]} and ${names[1]} are typing…` : `${names.length} devices are typing…`;
      break;
    }
    case 'view': {
      const next = chatView(message, selected!, outbox);
      if (!next) return;
      if (!live) {
        live = socket;
        // Replay pending sends even when a background tab defers animation frames.
        for (const request of outbox.pending) sendSubmission(request, socket);
      }
      scheduleView(next, socket);
      break;
    }
    case 'controlError':
      if (liveView?.run?.id === message.id || liveView?.queueIds?.includes(message.id)) {
        outbox.error = message.message;
        renderFeedback();
      }
      break;
    case 'threadError':
      if (message.thread !== selected?.thread) return;
      evictRecentChats((_, key) => key === chatKey(selected!));
      threadError.textContent = message.message;
      threadError.hidden = false;
      disconnectLive();
      break;
    case 'offline':
      clearRecentChats(selected!.id);
      disconnectLive();
      break;
    case 'ack':
    case 'error':
      completeSubmission(message.id, message.type === 'error' ? message.message : undefined);
      break;
  }
}

function clearChatView() {
  view = undefined;
  timelineMessages = [];
  earlier.hidden = true;
  scroll.reset();
  git.title = modelInfo.title = git.textContent = context.textContent = modelInfo.textContent = '';
  messages.replaceChildren();
  queuedPrompts.replaceChildren();
  queue.open = false;
  compacting.hidden = queue.hidden = empty.hidden = true;
  renderThreadHeader();
}

function evictRecentChats(remove: (agent: string, key: string) => boolean) {
  for (const [key, entry] of recentChats) if (remove(entry.agent, key)) recentChats.delete(key);
  if (previewChat && remove(previewChat.agent, chatKey(selected!))) {
    previewChat = undefined;
    historyRestore?.abort();
    clearChatView();
  }
}

function clearRecentChats(agent?: string) {
  if (agent === undefined) cacheableAgents.clear();
  else cacheableAgents.delete(agent);
  evictRecentChats(id => agent === undefined || id === agent);
}

function selectChat(agent: Chat | undefined) {
  const previous = selected;
  selected = agent;
  feedbackButton.hidden = !feedbackAgent();
  newThreadButton.hidden = !agent || Boolean(agent.thread);
  agentSettingsButton.hidden = !agent || !currentDevice;
  automationButton.hidden = !agent;
  appsButton.hidden = !currentDevice || !agent || !/^[a-z0-9-]{1,32}$/.test(agent.id);
  deviceButton.hidden = !agent?.android;
  terminalButton.disabled = browserButton.disabled = !agent || agent.status === 'offline';
  if (previous?.id === agent?.id && previous?.thread === agent?.thread) {
    if (previous?.name !== agent?.name || previous?.slug !== agent?.slug) renderAgent();
    return;
  }

  actions.hidePopover();
  automationDialog.close();
  appsDialog.close();
  chatDialog?.close();
  closeImagePreview();
  stopTyping();
  stopLive?.();
  stopLive = undefined;
  disconnectLive();
  sending = Promise.resolve();
  previewChat = undefined;
  threadError.hidden = true;
  outbox = loadOutbox(agent);
  clearChatView();
  runs.restore(outbox.options, outbox.recipient);
  prompt.value = outbox.draft;
  prompt.disabled = !agent;
  renderAgent();
  updateDraftImages();
  if (!agent) return;
  connectChat(agent);
  const key = chatKey(agent);
  const cached = cacheableAgents.has(agent.id) && !outbox.newThread && recentChats.get(key);
  if (cached) {
    recentChats.delete(key);
    recentChats.set(key, cached);
    previewChat = cached;
    renderView(cached.view, readingPositions.get(key));
    previewScrollTop = timeline.scrollTop;
  }
}

function connectChat(agent: Chat) {
  stopLive?.();
  disconnectLive();
  stopLive = connect(livePath(agent, outbox), receiveLive, code => {
    disconnectLive();
    if (code === 4003) {
      clearRecentChats(agent.id);
      agents = agents.filter(item => item.id !== agent.id);
      syncAgents();
      if (currentDevice && !currentDevice.admin) syncMemberSettings(currentDevice);
    } else evictRecentChats(id => id === agent.id);
  });
}

function readRunPrefix() {
  return `cloud-agents-read-run:${currentDevice!.id}:`;
}

function renderSidebar() {
  const entries = !currentDevice ? agents : agents.map<Agent>(agent =>
    agent.status === 'finished' && (!agent.finishedRunId || localStorage.getItem(readRunPrefix() + agent.id) === agent.finishedRunId)
      ? { ...agent, status: 'idle' } : agent);
  agentSidebar.render(currentDevice, entries, agentLayout, selected?.id, listState, pendingJobs);
}

function markFinishedRead() {
  if (!currentDevice || !selected?.finishedRunId || conversation.hidden || document.visibilityState !== 'visible' ||
      !document.hasFocus() || live?.readyState !== WebSocket.OPEN) return;
  const { id, finishedRunId } = selected;
  const key = readRunPrefix() + id;
  // The directory and conversation use separate sockets. Wait until the receipt is rendered.
  if (localStorage.getItem(key) === finishedRunId ||
      !liveView?.messages.some(row => row.run?.id === finishedRunId && row.run.status === 'finished')) return;
  localStorage.setItem(key, finishedRunId);
  renderSidebar();
  return true;
}

function syncAgents(fromRoute = false) {
  const recordingAgent = voice.agentId?.split(':')[0];
  if (recordingAgent && !agents.some(agent => agent.id === recordingAgent)) voice.cancel();
  const current = agents.find(agent => agent.id === selected?.id);
  const requested = agents.find(agent => agentPath(agent) === location.pathname);
  const agent = settingsSection ? current : fromRoute ? requested : current ?? requested;
  const thread = settingsSection || !fromRoute && current ? selected?.thread
    : new URLSearchParams(location.search).get('thread') || undefined;
  const next = agent && { ...agent, thread };
  if (selected && (settingsSection || selected.id !== next?.id || selected.thread !== next?.thread)) rememberChat(selected);
  home.hidden = Boolean(settingsSection || next);
  conversation.hidden = Boolean(settingsSection || !next);
  selectChat(next);
  syncChatTerminals(settingsSection ? undefined : next, agents);
  voice.showAgent(!settingsSection && next ? chatKey(next) : undefined);
  const path = next ? chatPath(next) : '/';
  if (!settingsSection && !listState && location.pathname + location.search !== path) history.replaceState(null, '', path);
  if (settingsBack.dataset.route !== path) settingsBack.dataset.route = path;
  if (settingsSection === 'agents') {
    const params = new URLSearchParams(location.search);
    const id = params.get('agent');
    const origin = id && agentSettingsChat(params);
    const originAgent = origin ? agents.find(agent => agent.id === id) : undefined;
    const back = origin && (originAgent || listState)
      ? chatPath({ ...origin, slug: originAgent?.slug ?? origin.slug }) : agentSettingsListPath;
    if (agentSettingsBack.dataset.route !== back) agentSettingsBack.dataset.route = back;
  }
  if (!markFinishedRead()) renderSidebar();
}

function sectionAllowed(section: string, profile: Device) {
  return profile.admin ? section !== 'instructions' : memberSections.has(section);
}

function syncRoute() {
  agentSidebar.close();
  settingsPage.querySelectorAll<HTMLElement>('.select-popup:popover-open').forEach(popup => popup.hidePopover());
  const section = Array.from(settingsPanels).find(panel => `/settings/${panel.dataset.section}` === location.pathname)?.dataset.section;
  if (preview.open) preview.close();
  automationDialog.close();
  appsDialog.close();
  closeImagePreview();
  const previous = settingsSection;
  settingsSection = section && currentDevice && sectionAllowed(section, currentDevice) ? section : undefined;
  if (previous === 'backups' && settingsSection !== previous) closeBackups();
  if (settingsSection) stopTyping();
  sidebar.hidden = Boolean(settingsSection);
  settingsPage.hidden = !settingsSection;
  syncAgents(true);
  if (previous !== settingsSection) {
    for (const panel of settingsPanels) panel.hidden = panel.dataset.section !== settingsSection;
    for (const button of settingsButtons) setCurrentPage(button, button.dataset.route === location.pathname);
    settingsContent.scrollTop = 0;
    settingsStatus.hidden = settingsSection !== 'agents' && settingsSection !== 'global';
    resources.show(settingsSection === 'resources');
  }
  if (settingsSection === 'agents') {
    const url = new URL(location.href);
    const id = url.searchParams.get('agent');
    const tab = agentSettingsTab(url.searchParams);
    if (id && url.searchParams.get('tab') !== tab) {
      url.searchParams.set('tab', tab);
      history.replaceState(history.state, '', url);
    }
    const route = id ? agentSettingsPath(id, tab) : agentSettingsListPath;
    const changed = route !== agentSettingsRoute;
    if (changed) {
      agentSettingsRoute = route;
      settingsContent.scrollTop = 0;
      if (previous !== settingsSection || !settings || id && (tab === 'models' || !settings.agents.some(agent => agent.id === id))) void loadSettings(currentDevice!);
    }
    renderAgentSettings(changed);
    setupProvisioning(syncRoute, getAgentLayout, currentDevice!.admin);
  } else if (previous === 'agents') {
    agentSettingsRoute = '';
    showAgentNavigation();
    if (currentDevice?.admin) {
      setupMachine(machine, '', returnToAgents);
      setupProvisioning(syncRoute, getAgentLayout);
    }
  }
  if (!settingsSection) {
    if (previous) renderAgent();
    return;
  }
  if (previous === settingsSection) return;
  if (settingsSection === 'automations') setupAutomations(currentDevice!.admin);
  else if (settingsSection === 'backups') setupBackups();
  else if (settingsSection === 'system') setupSystem();
  else if (settingsSection === 'providers') void setupProviders();
  else if (settingsSection === 'usage') void setupProviderUsage();
  else if (settingsSection === 'hosts') setupHosts();
  else if (settingsSection === 'notifications') setupNotifications();
  else if (settingsSection === 'voice') void showVoiceSettings(currentDevice!.admin);
  else if (settingsSection === 'users') {
    const profile = currentDevice!;
    if (profile.admin) renderInviteAgents();
    setupPeople(profile, api, (entry, unlink, revoke) => createDeviceRow(entry, profile, unlink, revoke));
  } else if (settingsSection === 'instructions') void loadInstructions(currentDevice!);
  else if (settingsSection === 'global') void loadSettings(currentDevice!);
}

function publicSession(device: Device) {
  return device.publicOrigin === location.origin || Boolean(device.email);
}

async function apiResponse(path: string, body?: unknown, signal?: AbortSignal) {
  const device = currentDevice;
  const response = await fetch(path, {
    redirect: 'manual', signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  if ((!currentDevice || publicSession(currentDevice)) && (response.type === 'opaqueredirect' ||
      (response.status === 401 || response.status === 403) && !response.headers.get('content-type')?.startsWith('application/json'))) {
    accessSignIn.hidden = false;
    if (currentDevice === device) clearRecentChats();
    throw new Error('Sign in to Cloudflare again');
  }
  if (currentDevice === device) {
    if (response.status === 401) clearRecentChats();
    else if (response.status === 403 && path.startsWith('/api/history/')) clearRecentChats(decodeURIComponent(path.split('/')[3]));
  }
  if (response.ok) accessSignIn.hidden = true;
  return response;
}

async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await apiResponse(path, body, signal);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function readPairLink() {
  if (!location.hash.startsWith('#pair=')) return;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  if (!currentDevice) pairCode.value = params.get('pair')!;
}

settingsPage.addEventListener('peoplechange', () => {
  clearProviders();
  resetOwnInvite();
  clearInvite();
});

function showPairing(error = '') {
  closeBackups();
  clearPeople();
  clearProviders();
  resources.reset();
  voice.cancel();
  voice.showAgent();
  stopDirectory?.();
  stopDirectory = undefined;
  currentDevice = undefined;
  for (let i = sessionStorage.length - 1; i >= 0; i--) {
    const key = sessionStorage.key(i)!;
    if (key.startsWith('cloud-agents-outbox:')) {
      const state: Outbox = JSON.parse(sessionStorage.getItem(key)!);
      void deleteImages([...(state.images ?? []), ...state.pending.flatMap(request => request.images ?? [])]);
    }
    if (key.startsWith('cloud-agents-')) sessionStorage.removeItem(key);
  }
  outboxes.clear();
  readingPositions.clear();
  clearRecentChats();
  agents = [];
  grantable.clear();
  agentLayout = undefined;
  pendingJobs = [];
  setupProvisioning(syncRoute, getAgentLayout, false);
  listState = 'connecting';
  settingsSection = undefined;
  agentSettingsRoute = '';
  selectChat(undefined);
  syncChatTerminals(undefined, []);
  renderSidebar();
  clearSettings();
  loadingSettings = savingSettings = false;
  memberAgentIds = undefined;
  instructionRows.clear();
  instructionsList.replaceChildren();
  instructionsStatus.textContent = '';
  resetAutomations();
  inviteDevice.hidden = true;
  inviteDevice.open = false;
  inviteAgentList.replaceChildren();
  inviteForm.reset();
  refreshSelect(inviteType);
  inviteOptions.hidden = true;
  clearInvite();
  home.hidden = sidebar.hidden = conversation.hidden = openSettings.hidden = settingsPage.hidden = true;
  document.body.classList.remove('loading');
  document.body.classList.add('pairing');
  pairError.textContent = error;
  pairScreen.hidden = pairSubmit.disabled = false;
  if (matchMedia('(hover: hover) and (pointer: fine)').matches) (pairCode.value ? pairName : pairCode).focus();
}

function startSession(profile: Device) {
  clearRecentChats();
  currentDevice = profile;
  accessSignIn.hidden = true;
  inviteDevice.hidden = !profile.admin;
  inviteOptions.hidden = !profile.admin || !profile.publicOrigin?.startsWith('https://');
  inviteType.disabled = Boolean(profile.email);
  inviteType.value = profile.email ? 'public' : 'private';
  inviteOwn.checked = false;
  inviteOwnEmail.value = profile.email ?? '';
  refreshSelect(inviteType);
  updateInvite();
  initNotifications();
  pairForm.reset();
  pairScreen.hidden = true;
  document.body.classList.remove('loading', 'pairing');
  openSettings.hidden = false;
  for (const button of settingsButtons) button.hidden = !sectionAllowed(button.dataset.route!.split('/').at(-1)!, profile);
  settingsNav.querySelector(`[data-route="${agentSettingsListPath}"]`)!.textContent = profile.admin ? 'Agents' : 'Models';
  agentSettingsButton.querySelector('span')!.textContent = profile.admin ? 'Agent settings' : 'Models';
  syncRoute();
  let disconnectTimer: number | undefined;
  const stop = connect('/agents', data => {
    const message: DirectoryMessage = JSON.parse(data);
    const active = settingsSection === 'agents' ? new URLSearchParams(location.search).get('agent') : null;
    if (message.type === 'catalog') {
      updateAgentCatalog(message.agent, message.catalog);
      if (active === message.agent) renderAgentSettings();
      return;
    }
    if (message.completed) void completionAlert(message.completed, message.message, message.thread, message.slug);
    const changed = agents.length !== message.agents.length || message.agents.some((agent, i) =>
      agent.id !== agents[i].id || agent.name !== agents[i].name);
    const nextGrants = new Set(message.grantable);
    const grantsChanged = nextGrants.size !== grantable.size || [...nextGrants].some(id => !grantable.has(id));
    grantable = nextGrants;
    const wasLoading = Boolean(listState);
    if (wasLoading) accessSignIn.hidden = true;
    const reconnected = active && !agents.some(agent => agent.id === active && agent.status !== 'offline') &&
      message.agents.some(agent => agent.id === active && agent.status !== 'offline');
    const disconnected = active && agents.some(agent => agent.id === active && agent.status !== 'offline') &&
      message.agents.some(agent => agent.id === active && agent.status === 'offline');
    for (const agent of message.agents) {
      if (agent.status === 'offline') updateAgentCatalog(agent.id, undefined);
    }
    cacheableAgents = new Set(message.agents.filter(agent => agent.status !== 'offline').map(agent => agent.id));
    evictRecentChats(id => !cacheableAgents.has(id));
    agents = message.agents;
    agentLayout = message.layout;
    pendingJobs = message.pending ?? [];
    clearTimeout(disconnectTimer);
    listState = undefined;
    syncAgents();
    if (changed) runs.refreshNames();
    if (!profile.admin && (changed || wasLoading)) syncMemberSettings(profile);
    if (profile.admin && settingsSection === 'users' && (changed || wasLoading || grantsChanged)) syncGrantChoices();
    if ((settingsSection === 'agents' || settingsSection === 'global') && changed && settings &&
        (agents.length !== settings.agents.length || agents.some(agent => !settings!.agents.some(entry => entry.id === agent.id && entry.name === agent.name)))) {
      void loadSettings(profile);
    }
    if (active && agents.some(agent => agent.id === active && agent.status !== 'offline') &&
        (wasLoading || !settings?.agents.find(entry => entry.id === active)?.catalog)) void loadSettings(profile);
    if (disconnected) renderAgentSettings();
    if (reconnected) retryWorkspace();
  }, code => {
    clearRecentChats();
    if (listState !== 'reconnecting' && listState !== 'disconnected') {
      listState = 'reconnecting';
      // Keep the last directory snapshot visible until the outage lasts five seconds.
      disconnectTimer = window.setTimeout(() => {
        listState = 'disconnected';
        renderSidebar();
      }, 5000);
    }
    if (grantable.size) {
      grantable.clear();
      if (settingsSection === 'users') syncGrantChoices();
    }
    if (code === 1006 && publicSession(profile) && accessSignIn.hidden) {
      // A failed upgrade does not expose the Access login redirect to JavaScript.
      void apiResponse('/api/me').catch(() => {});
    }
  });
  stopDirectory = () => {
    clearTimeout(disconnectTimer);
    stop();
  };
}

function clearSettings() {
  settings = undefined;
  catalogUpdates.clear();
  settingsStatus.textContent = '';
  globalForm.hidden = noSettingsAgents.hidden = true;
  globalForm.querySelector('textarea')!.defaultValue = '';
  globalForm.reset();
  globalForm.querySelector('.save-status')!.textContent = '';
  agentRows.clear();
  agentSettingsList.replaceChildren();
  editors.clear();
  agentEditors.replaceChildren();
  showAgentNavigation();
  setupMachine(machine, '', returnToAgents);
  preview.close();
  preview.querySelectorAll('p').forEach(text => { text.textContent = ''; });
}

function settingsSaveButton(form: HTMLFormElement) {
  return form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
}

function settingsChanged(form: HTMLFormElement) {
  const name = form.querySelector<HTMLInputElement>('input[name="name"]');
  const instructions = form.querySelector('textarea');
  return (name && name.value.trim() !== name.defaultValue) ||
    (instructions && instructions.value !== instructions.defaultValue) || Object.keys(changedModelChoices(form)).length > 0;
}

function updateSettingsSave(form: HTMLFormElement) {
  settingsSaveButton(form).ariaDisabled = String(savingSettings || !settingsChanged(form));
}

function setSettingsField(field: HTMLInputElement | HTMLTextAreaElement, value: string, submitted = field.defaultValue) {
  const unchanged = field.value === submitted;
  if (field.defaultValue !== value) field.defaultValue = value;
  if (unchanged && field.value !== value) field.value = value;
}

function agentSettingsPath(id: string, tab: string, chat?: ChatLocation) {
  const params = new URLSearchParams({ agent: id, tab });
  if (chat) {
    params.set('chat', chat.slug);
    if (chat.thread) params.set('thread', chat.thread);
  }
  return `${agentSettingsListPath}?${params}`;
}

function agentSettingsChat(params: URLSearchParams) {
  const slug = params.get('chat');
  if (slug && /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u.test(slug)) return { slug, thread: params.get('thread') || undefined };
}

function agentSettingsTab(params: URLSearchParams) {
  if (!currentDevice?.admin) return params.get('tab') === 'threads' ? 'threads' : 'models';
  // GitHub manifest redirects do not include a tab.
  if (['code', 'state', 'error'].some(key => params.has(key))) return 'workspace';
  const tab = params.get('tab');
  return agentTabs.find(button => button.dataset.tab === tab)?.dataset.tab ?? 'general';
}

function setCurrentPage(button: HTMLButtonElement, current: boolean) {
  if (current) button.setAttribute('aria-current', 'page');
  else button.removeAttribute('aria-current');
}

function showAgentNavigation(id?: string, tab?: string, name = 'Agent settings', chat?: ChatLocation) {
  settingsBack.hidden = settingsNav.hidden = Boolean(id);
  agentSettingsBack.hidden = agentSettingsNav.hidden = !id;
  const title = id ? name : 'Settings';
  if (settingsTitle.textContent !== title) settingsTitle.textContent = title;
  if (!id) return;
  for (const button of agentTabs) {
    const tabName = button.dataset.tab!;
    button.hidden = !currentDevice?.admin && tabName !== 'models' && tabName !== 'threads';
    const path = agentSettingsPath(id, tabName, chat);
    if (button.dataset.route !== path) button.dataset.route = path;
    setCurrentPage(button, tabName === tab);
  }
}

function returnToAgents() {
  history.replaceState(null, '', agentSettingsListPath);
  syncRoute();
  void loadSettings(currentDevice!);
}

function renderAgentList(next: AgentModels[]) {
  const ids = new Set(next.map(agent => agent.id));
  for (const [id, row] of agentRows) {
    if (ids.has(id)) continue;
    row.remove();
    agentRows.delete(id);
    editors.get(id)?.remove();
    editors.delete(id);
  }
  for (const { id, name } of next) {
    let row = agentRows.get(id);
    if (!row) {
      row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.route = agentSettingsPath(id, currentDevice!.admin ? 'general' : 'models');
      row.append(button);
      agentRows.set(id, row);
      agentSettingsList.append(row);
    }
    const button = row.firstElementChild!;
    if (button.textContent !== name) button.textContent = name;
  }
  noSettingsAgents.hidden = Boolean(next.length);
}

function getAgentEditor(agent: AgentModels & { instructions?: string }) {
  const { id } = agent;
  let editor = editors.get(id);
  if (!editor) {
    editor = agentEditor.content.firstElementChild!.cloneNode(true) as HTMLElement;
    if (!currentDevice!.admin) editor.querySelectorAll('[data-agent-tab]:not([data-agent-tab="models"], [data-agent-tab="threads"])').forEach(panel => panel.remove());
    for (const form of editor.querySelectorAll<HTMLFormElement>('form[data-scope]')) form.dataset.id = id;
    const general = editor.querySelector<HTMLFormElement>('[data-scope="agent"]');
    general?.querySelector('.preview-button')!.addEventListener('click', () => showPreview(general));
    editors.set(id, editor);
    agentEditors.append(editor);
  }
  const form = editor.querySelector<HTMLFormElement>('[data-scope="agent"]');
  if (form) {
    setSettingsField(form.querySelector('input')!, agent.name);
    setSettingsField(form.querySelector('textarea')!, agent.instructions!);
    updateSettingsSave(form);
  }
  return editor;
}

function retryWorkspace() {
  agentEditors.querySelector<HTMLButtonElement>(
    '.agent-settings-editor:not([hidden]) [data-agent-tab="workspace"]:not([hidden]) .workspace-retry:not([hidden])',
  )?.click();
}

function renderAgentSettings(routeChanged = false) {
  const params = new URLSearchParams(location.search);
  const id = params.get('agent');
  const agent = settings?.agents.find(entry => entry.id === id);
  const nested = Boolean(id && (agent || loadingSettings));
  const tab = agentSettingsTab(params);
  const active = document.activeElement;
  const focusTitle = routeChanged && (nested ? agentOverview.contains(active) : active === agentSettingsBack || agentSettingsNav.contains(active));
  agentOverview.hidden = nested;
  settingsAgentNotFound.hidden = !settings || !id || nested;
  showAgentNavigation(nested ? id! : undefined, tab, agent?.name, agentSettingsChat(params));
  const title = nested ? agentTabs.find(button => button.dataset.tab === tab)!.textContent : currentDevice!.admin ? 'Agents' : 'Models';
  if (agentSettingsTitle.textContent !== title) agentSettingsTitle.textContent = title;
  if (focusTitle) agentSettingsTitle.focus({ preventScroll: true });
  if (currentDevice!.admin) setupMachine(machine, tab === 'vm' ? agent?.id ?? '' : '', returnToAgents);
  const editor = agent && getAgentEditor(agent);
  for (const entry of editors.values()) entry.hidden = entry !== editor;
  if (!editor || !agent) return;
  for (const panel of editor.querySelectorAll<HTMLElement>('[data-agent-tab]')) {
    panel.hidden = panel.dataset.agentTab !== tab;
    if (panel.hidden) continue;
    if (tab === 'models') {
      const form = panel as HTMLFormElement;
      const ready = Boolean(agent.catalog);
      form.querySelector<HTMLElement>('.model-settings')!.hidden = !ready;
      form.querySelector<HTMLElement>('.model-catalog-status')!.hidden = ready;
      form.querySelector<HTMLElement>('.save-actions')!.hidden = !ready;
      modelFields(form, agent);
      updateSettingsSave(form);
    } else if (tab === 'threads') {
      const current = agents.find(item => item.id === agent.id);
      if (current && (routeChanged || !initializedAgentTabs.has(panel))) {
        initializedAgentTabs.add(panel);
        setupManualThreads(panel, current);
      }
    } else if (tab === 'backups' || tab === 'automations') {
      if (routeChanged || !initializedAgentTabs.has(panel)) {
        initializedAgentTabs.add(panel);
        if (tab === 'automations') setupAgentAutomations(panel, agent.id, agentSettingsTitle);
        else setupBackupSchedule(panel.querySelector<HTMLElement>('.backup-schedule-settings')!, agent.id);
      }
    } else if (!initializedAgentTabs.has(panel)) {
      initializedAgentTabs.add(panel);
      if (tab === 'environment') setupEnvironment(panel, agent.id);
      else if (tab === 'skills') setupSkills(panel, agent.id);
      else if (tab === 'mcp') setupMcp(panel, agent.id);
      else if (tab === 'workspace') setupWorkspace(editor, agent.id);
    } else if (tab === 'skills' && routeChanged) {
      panel.querySelector<HTMLButtonElement>('.skills-reload')!.click();
    } else if (tab === 'workspace' && routeChanged && agents.some(entry => entry.id === agent.id && entry.status !== 'offline')) {
      retryWorkspace();
    }
  }
}

type RepositoryTarget = 'primary' | 'replace' | 'additional';
const repositoryUrl = /^(?:git@[\w.-]+:[\w][\w.-]*\/[\w][\w.-]*\.git|https:\/\/[\w.-]+\/[\w][\w.-]*\/[\w][\w.-]*)$/;

const githubUpdates = new BroadcastChannel('cloud-agents-github');
githubUpdates.onmessage = ({ data }) => {
  editors.get(data)?.querySelector<HTMLButtonElement>('.workspace-retry')?.click();
};

function setupWorkspace(editor: HTMLElement, agentId: string) {
  const section = editor.querySelector<HTMLElement>('.workspace-settings')!;
  const fields = section.querySelector('fieldset')!;
  const directory = section.querySelector('.workspace-path')!;
  const remote = section.querySelector('.workspace-remote')!;
  const change = section.querySelector<HTMLButtonElement>('.workspace-change')!;
  const add = section.querySelector<HTMLButtonElement>('.workspace-add')!;
  const primary = section.querySelector('.workspace-primary')!;
  const additional = section.querySelector('.workspace-additional')!;
  const list = section.querySelector<HTMLUListElement>('.workspace-repositories')!;
  const rowTemplate = section.querySelector<HTMLTemplateElement>('.workspace-repository-row')!;
  const identity = section.querySelector<HTMLFormElement>('.workspace-identity')!;
  const name = identity.querySelector<HTMLInputElement>('[name="name"]')!;
  const email = identity.querySelector<HTMLInputElement>('[name="email"]')!;
  const publicKey = section.querySelector('.workspace-key code')!;
  const generate = section.querySelector<HTMLButtonElement>('.generate-key')!;
  const copy = section.querySelector<HTMLButtonElement>('.workspace-key .copy-key')!;
  const repository = section.querySelector<HTMLFormElement>('.workspace-repository')!;
  const url = repository.querySelector('input')!;
  const picker = repository.querySelector('select')!;
  enhanceSelect(picker);
  const pickerButton = repository.querySelector<HTMLButtonElement>('.select-trigger')!;
  const pickerPlaceholder = picker.options[0];
  const clone = repository.querySelector<HTMLButtonElement>('.workspace-clone')!;
  const cancel = repository.querySelector<HTMLButtonElement>('.workspace-cancel')!;
  const ssh = section.querySelector<HTMLDetailsElement>('.workspace-ssh')!;
  const deploy = ssh.querySelector<HTMLElement>('.workspace-deploy-key')!;
  const deployUrl = deploy.querySelector('input')!;
  const generateDeploy = deploy.querySelector('button')!;
  const deployValue = deploy.querySelector<HTMLElement>('.workspace-deploy-value')!;
  const deployKey = deployValue.querySelector('code')!;
  const copyDeploy = deploy.querySelector<HTMLButtonElement>('.copy-key')!;
  const status = section.querySelector('.save-status')!;
  const retry = section.querySelector<HTMLButtonElement>('.workspace-retry')!;
  const rows = new Map<string, HTMLElement>();
  const keys = new Map<string, string>();
  const drafts: Partial<Record<RepositoryTarget, string>> = {};
  let granted: string[] = [];
  let occupied = false;
  let target: RepositoryTarget | undefined;
  let busy = false;
  const github = setupGitHub(editor.querySelector<HTMLElement>('.github-settings')!, async body => {
    update(await send(body), body);
    githubUpdates.postMessage(agentId);
  }, agentId, () => settings!.agents.find(agent => agent.id === agentId)!.name);

  function setStatus(message: string, error = false) {
    status.toggleAttribute('data-error', error);
    status.textContent = message;
  }

  function setBusy(value: boolean, body: WorkspaceRequest) {
    busy = value;
    if (body.action === 'identity') name.readOnly = email.readOnly = value;
    if (body.action === 'clone') {
      url.readOnly = value;
      picker.disabled = value || !granted.length;
      refreshSelect(picker);
    }
    for (const button of section.querySelectorAll('button:not(.copy-key, .select-trigger)')) button.ariaDisabled = String(value);
    github.setBusy(value);
  }

  async function send(body: WorkspaceRequest) {
    setBusy(true, body);
    try {
      return await api<WorkspaceInfo>('/api/workspace/' + encodeURIComponent(agentId), body);
    } finally {
      setBusy(false, body);
    }
  }

  function updatePicker(repos = granted) {
    const selected = picker.value;
    const changed = repos.length !== granted.length || repos.some((repo, i) => repo !== granted[i]);
    if (changed) {
      const focused = picker.parentElement!.contains(document.activeElement);
      granted = repos;
      pickerPlaceholder.text = repos.length ? 'Choose a granted repository' : 'No granted repositories';
      picker.replaceChildren(pickerPlaceholder, ...repos.map(repo => new Option(repo, `https://github.com/${repo}.git`)));
      picker.disabled = !repos.length;
      if (picker.disabled && focused) url.focus({ preventScroll: true });
    }
    picker.value = url.value.trim();
    if (picker.selectedIndex < 0) picker.selectedIndex = 0;
    if (changed || selected !== picker.value) refreshSelect(picker);
  }

  function renderDeployKey() {
    const typedUrl = deployUrl.value.trim();
    generateDeploy.disabled = !typedUrl.startsWith('git@') || !repositoryUrl.test(typedUrl);
    const key = keys.get(typedUrl) ?? '';
    if (deployKey.textContent !== key) deployKey.textContent = key;
    deployValue.hidden = !key;
  }

  function stage(next?: RepositoryTarget) {
    if (target) drafts[target] = url.value;
    target = next;
    repository.hidden = !next;
    if (!next) return;
    const parent = next === 'additional' ? additional : primary;
    if (repository.parentElement !== parent) parent.append(repository);
    clone.textContent = next === 'replace' ? 'Replace primary repository' : 'Clone repository';
    url.value = drafts[next] ?? '';
    updatePicker();
  }

  function update(info: WorkspaceInfo, body: WorkspaceRequest) {
    const initial = fields.hidden;
    occupied = info.occupied || Boolean(info.remote);
    const focused = document.activeElement;
    setSettingsField(name, info.name, body.action === 'identity' ? name.value : name.defaultValue);
    setSettingsField(email, info.email, body.action === 'identity' ? email.value : email.defaultValue);
    const remoteText = info.remote || (occupied ? 'Workspace is not empty' : 'Not configured');
    if (directory.textContent !== info.directory) directory.textContent = info.directory;
    if (remote.textContent !== remoteText) remote.textContent = remoteText;
    const changeText = occupied ? 'Change repository' : 'Clone repository';
    if (change.textContent !== changeText) change.textContent = changeText;
    if (publicKey.textContent !== info.publicKey) publicKey.textContent = info.publicKey;
    publicKey.parentElement!.hidden = !info.publicKey;
    generate.hidden = Boolean(info.publicKey);
    for (const [repoName, row] of rows) {
      if (!info.repositories.some(entry => entry.name === repoName)) {
        row.remove();
        rows.delete(repoName);
      }
    }
    for (const entry of info.repositories) {
      if (rows.has(entry.name)) continue;
      const row = rowTemplate.content.firstElementChild!.cloneNode(true) as HTMLElement;
      const path = `/home/agent/repositories/${entry.name}`;
      row.querySelector('strong')!.textContent = entry.name;
      row.title = entry.remote;
      row.querySelector('code')!.textContent = path;
      const archive = row.querySelector('button')!;
      archive.setAttribute('aria-label', `Archive ${entry.name}`);
      archive.addEventListener('click', () => {
        if (!busy && confirm(`Archive ${entry.name}? This moves ${path} aside without deleting it.`)) {
          void request({ action: 'archive', name: entry.name }, 'Archiving repository…', 'Repository archived');
        }
      });
      rows.set(entry.name, row);
      list.append(row);
    }
    list.hidden = !rows.size;
    if (body.action === 'generate' && body.url && info.generatedKey) keys.set(body.url, info.generatedKey);
    if (body.action === 'clone') {
      if (target) delete drafts[target];
      target = undefined;
      repository.hidden = true;
    }
    fields.hidden = false;
    retry.hidden = true;
    updatePicker(info.github?.repositories ?? []);
    renderDeployKey();
    if (focused === generate && generate.hidden) copy.focus({ preventScroll: true });
    if (body.action === 'clone' && repository.contains(focused)) {
      (body.target === 'additional' ? add : change).focus({ preventScroll: true });
    }
    if (body.action === 'archive' && focused && !focused.isConnected) add.focus({ preventScroll: true });
    if (initial && focused === retry) change.focus({ preventScroll: true });
    github.update(info.github);
  }

  async function request(body: WorkspaceRequest, progress: string, success = '') {
    if (busy) return;
    setStatus(progress);
    try {
      const info = await send(body);
      update(info, body);
      setStatus(info.archived ? `${body.action === 'clone' ? 'Repository cloned. Previous workspace archived at' : 'Repository archived at'} ${info.archived}` : success);
    } catch (error) {
      retry.hidden = !fields.hidden;
      setStatus((error as Error).message, true);
    }
  }

  retry.addEventListener('click', () => void request({ action: 'status' }, 'Loading workspace…'));
  identity.addEventListener('submit', event => {
    event.preventDefault();
    void request({ action: 'identity', name: name.value.trim(), email: email.value.trim() }, 'Saving Git identity…', 'Git identity saved');
  });
  generate.addEventListener('click', () => void request({ action: 'generate' }, 'Generating SSH key…', 'SSH key generated'));
  generateDeploy.addEventListener('click', () => {
    void request({ action: 'generate', url: deployUrl.value.trim() }, 'Generating deploy key…', 'Deploy key ready');
  });
  setupCopy(copy, () => publicKey.textContent!);
  setupCopy(copyDeploy, () => deployKey.textContent!);
  function openForm(next: RepositoryTarget) {
    if (busy) return;
    stage(next);
    (picker.disabled ? url : pickerButton).focus();
  }
  change.addEventListener('click', () => openForm(occupied ? 'replace' : 'primary'));
  add.addEventListener('click', () => openForm('additional'));
  cancel.addEventListener('click', () => {
    if (busy) return;
    const action = target === 'additional' ? add : change;
    stage();
    action.focus({ preventScroll: true });
  });
  picker.addEventListener('change', () => { url.value = picker.value; });
  url.addEventListener('input', () => updatePicker());
  deployUrl.addEventListener('input', renderDeployKey);
  repository.addEventListener('submit', event => {
    event.preventDefault();
    if (busy || !target) return;
    const typedUrl = url.value.trim();
    if (!repositoryUrl.test(typedUrl)) {
      setStatus('Enter git@host:org/repo.git or https://host/org/repo without credentials', true);
      url.focus({ preventScroll: true });
      return;
    }
    const cloning = !event.submitter || event.submitter === clone;
    if (cloning && target === 'replace' && !confirm('Replace the primary repository? This moves the existing workspace and its files to an archive without deleting them.')) return;
    if (cloning) void request({ action: 'clone', url: typedUrl, target }, 'Cloning repository…', 'Repository cloned');
    else void request({ action: 'test', url: typedUrl, target }, 'Testing connection…', 'Connection works');
  });
  void request({ action: 'status' }, 'Loading workspace…');
}

function showPreview(form: HTMLFormElement) {
  if (!settings || !('global' in settings)) return;
  const layers = [settings.system, settings.global, form.querySelector('textarea')!.value];
  preview.querySelectorAll('li p').forEach((text, index) => {
    text.textContent = layers[index] || 'None';
  });
  preview.showModal();
  preview.querySelector('ol')!.scrollTop = 0;
}

function updateAgentCatalog(id: string, catalog: AgentModels['catalog']) {
  if (loadingSettings || savingSettings) catalogUpdates.set(id, catalog);
  const agent = settings?.agents.find(entry => entry.id === id);
  if (agent) agent.catalog = catalog;
}

function applyAgentCatalogUpdate(agent: AgentModels) {
  if (catalogUpdates.has(agent.id)) agent.catalog = catalogUpdates.get(agent.id);
}

function applySettings(next: SettingsData) {
  if ('global' in next) {
    setSettingsField(globalForm.querySelector('textarea')!, next.global);
    updateSettingsSave(globalForm);
    globalForm.hidden = false;
  } else if (memberAgentIds) {
    next.agents = next.agents.filter(({ id }) => memberAgentIds!.has(id));
  }
  next.agents.forEach(applyAgentCatalogUpdate);
  settings = next;
  renderAgentList(next.agents);
}

async function loadSettings(device: Device) {
  if (loadingSettings || savingSettings) return;
  const previous = settings;
  const grants = memberAgentIds;
  loadingSettings = true;
  settingsStatus.removeAttribute('data-error');
  if (!settings) settingsStatus.textContent = 'Loading settings…';
  try {
    const next = device.admin ? await api<Settings>('/api/settings') : await api<{ agents: AgentModels[] }>('/api/models');
    if (currentDevice !== device || settings !== previous || savingSettings) return;
    applySettings(next);
    settingsStatus.textContent = '';
  } catch (error) {
    if (currentDevice !== device) return;
    settingsStatus.setAttribute('data-error', '');
    settingsStatus.textContent = (error as Error).message;
  } finally {
    if (currentDevice === device) {
      loadingSettings = false;
      if (!savingSettings) catalogUpdates.clear();
      if (!device.admin && grants !== memberAgentIds && settingsSection === 'agents' && !savingSettings) {
        void loadSettings(device);
        return;
      }
      if (settingsSection === 'agents') {
        const wasHidden = agentOverview.hidden;
        renderAgentSettings();
        if (device.admin && wasHidden && !agentOverview.hidden) setupProvisioning(syncRoute, getAgentLayout);
      }
    }
  }
}

function createDeviceRow(entry: UserDevice, profile: Device, unlink: (button: HTMLButtonElement) => void, revoked: () => void) {
  const row = deviceRow.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const self = entry.id === profile.id;
  const name = row.querySelector('.device-name')!;
  const email = row.querySelector<HTMLElement>('.device-email')!;
  const active = row.querySelector('.device-active')!;
  const access = row.querySelector<HTMLElement>('.device-access')!;
  const actions = row.querySelector<HTMLElement>('.device-actions')!;
  const rename = row.querySelector<HTMLButtonElement>('.rename-device')!;
  const renameForm = row.querySelector<HTMLFormElement>('.device-rename')!;
  const input = renameForm.querySelector('input')!;
  const renameSave = settingsSaveButton(renameForm);
  const renameCancel = renameForm.querySelector<HTMLButtonElement>('.cancel-rename')!;
  const renameStatus = renameForm.querySelector('.save-status')!;
  const edit = row.querySelector<HTMLButtonElement>('.edit-access')!;
  const unlinkButton = row.querySelector<HTMLButtonElement>('.unlink-device')!;
  const revoke = row.querySelector<HTMLButtonElement>('.revoke')!;
  const form = row.querySelector<HTMLFormElement>('.device-grants')!;
  const fields = form.querySelector('fieldset')!;
  const grantList = fields.querySelector('.device-agent-list')!;
  const grantError = fields.querySelector('.device-grants-error')!;
  const save = settingsSaveButton(form);
  const cancel = form.querySelector<HTMLButtonElement>('.cancel-grants')!;
  let renaming = false;
  rename.hidden = !profile.admin && !self;
  access.hidden = !profile.admin;

  function updateRenameSave() {
    renameSave.ariaDisabled = String(renaming || !input.value.trim() || input.value.trim() === entry.name);
  }

  function refresh() {
    name.textContent = self ? `${entry.name} (this device)` : entry.name;
    email.textContent = entry.email ?? '';
    email.hidden = !profile.admin || !entry.email;
    active.textContent = `Last active: ${new Date(entry.lastActive).toLocaleString()}`;
    rename.setAttribute('aria-label', `Rename device ${entry.name}`);
    unlinkButton.setAttribute('aria-label', `Unlink ${entry.name}`);
    setSettingsField(input, entry.name);
    updateRenameSave();
    if (profile.admin) {
      const names = entry.agents!.map(id => agents.find(agent => agent.id === id)?.name ?? id);
      access.textContent = entry.admin ? 'Admin access' : `Agents: ${names.join(', ') || 'None'}`;
      edit.disabled = revoke.ariaDisabled === 'true' || Boolean(listState && !agents.length);
      edit.hidden = entry.admin!;
      edit.setAttribute('aria-label', `Edit access for ${entry.name}`);
      revoke.setAttribute('aria-label', `Revoke ${entry.name}`);
      if (!form.hidden) renderGrantChoices(grantList, entry.agents);
    }
    actions.hidden = !form.hidden || !renameForm.hidden || [rename, edit, unlinkButton, revoke].every(button => button.hidden);
  }

  function closeRename() {
    const focused = renameForm.contains(document.activeElement);
    renameForm.hidden = true;
    actions.hidden = false;
    if (focused) rename.focus({ preventScroll: true });
  }

  rename.addEventListener('click', () => {
    input.value = entry.name;
    renameStatus.textContent = '';
    actions.hidden = true;
    renameForm.hidden = false;
    updateRenameSave();
    input.focus();
    input.select();
  });
  input.addEventListener('input', updateRenameSave);
  renameCancel.addEventListener('click', closeRename);
  renameForm.addEventListener('submit', async event => {
    event.preventDefault();
    if (renameSave.ariaDisabled === 'true') return;
    const submitted = input.value;
    renaming = renameCancel.disabled = true;
    updateRenameSave();
    renameStatus.textContent = '';
    try {
      const updated = await api<UserDevice>('/api/devices/rename', { id: entry.id, name: submitted.trim() });
      if (currentDevice !== profile || !row.isConnected) return;
      setSettingsField(input, updated.name, submitted);
      entry.name = updated.name;
      if (self) profile.name = updated.name;
      refresh();
      if (input.value === entry.name) closeRename();
      renameStatus.textContent = '';
    } catch (error) {
      renameStatus.textContent = (error as Error).message;
    } finally {
      renaming = renameCancel.disabled = false;
      updateRenameSave();
    }
  });

  function update(next: UserDevice, canUnlink: boolean) {
    entry = next;
    unlinkButton.hidden = !canUnlink || Boolean(profile.admin && profile.email && !entry.email);
    refresh();
  }

  unlinkButton.onclick = () => {
    if (unlinkButton.ariaDisabled === 'true' || !confirm(`Unlink ${entry.name}? It will lose access to this user's provider connections. Agent access will not change`)) return;
    unlink(unlinkButton);
  };

  if (profile.admin) {
    revoke.hidden = self;
    edit.addEventListener('click', () => {
      renderGrantChoices(grantList, entry.agents, entry.agents);
      grantError.textContent = '';
      actions.hidden = true;
      form.hidden = false;
      (grantList.querySelector('input') ?? save).focus();
    });
    function closeEditor() {
      const focused = form.contains(document.activeElement);
      form.hidden = true;
      actions.hidden = false;
      if (focused) edit.focus({ preventScroll: true });
    }
    cancel.addEventListener('click', closeEditor);
    grantList.addEventListener('change', () => renderGrantChoices(grantList, entry.agents));
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (save.ariaDisabled === 'true') return;
      const submitted = selectedGrants(grantList);
      save.ariaDisabled = 'true';
      cancel.disabled = true;
      grantError.textContent = '';
      try {
        const updated = await api<Device>('/api/devices/grants', { id: entry.id, agents: submitted });
        if (currentDevice !== profile || !row.isConnected) return;
        entry.agents = updated.agents;
        if (String(selectedGrants(grantList)) === String(submitted)) closeEditor();
        refresh();
      } catch (error) {
        grantError.textContent = (error as Error).message;
      } finally {
        save.removeAttribute('aria-disabled');
        cancel.disabled = false;
      }
    });
    revoke.addEventListener('click', async () => {
      if (revoke.ariaDisabled === 'true' || !confirm(`Revoke access for ${entry.name}?`)) return;
      revoke.ariaDisabled = 'true';
      edit.disabled = rename.disabled = unlinkButton.disabled = true;
      usersError.textContent = '';
      try {
        await api('/api/revoke', { id: entry.id });
        if (currentDevice === profile && row.isConnected) revoked();
      } catch (error) {
        if (currentDevice === profile) usersError.textContent = (error as Error).message;
      } finally {
        revoke.removeAttribute('aria-disabled');
        rename.disabled = unlinkButton.disabled = false;
        refresh();
      }
    });
  }
  return { row, refresh, update };
}

function selectedGrants(list = inviteAgentList) {
  return Array.from(list.querySelectorAll<HTMLInputElement>('input:checked'), input => input.value);
}

function publicInvite() {
  return !inviteOptions.hidden && inviteType.value === 'public';
}

function updateInvite() {
  const own = inviteOwn.checked;
  const admin = own || inviteAdmin.checked;
  const fixedEmail = own && Boolean(currentDevice?.email);
  inviteEmail.parentElement!.hidden = fixedEmail;
  inviteOwnEmail.parentElement!.hidden = !fixedEmail;
  inviteEmail.required = publicInvite() && !fixedEmail;
  inviteEmail.disabled = !inviteEmail.required;
  inviteOwnAccess.hidden = !own;
  inviteAdmin.parentElement!.hidden = own;
  inviteAgents.hidden = admin;
  inviteSubmit.disabled = !admin && !selectedGrants().length;
  inviteSubmit.ariaDisabled = String(creatingInvite || inviteSubmit.disabled);
}

function resetOwnInvite() {
  if (!inviteOwn.checked) return;
  const focused = document.activeElement;
  inviteOwn.checked = false;
  updateInvite();
  if (focused === inviteOwnEmail || (focused === inviteSubmit && inviteSubmit.disabled)) {
    inviteOwn.focus({ preventScroll: true });
  }
}

function clearInvite() {
  if (inviteResult.contains(document.activeElement)) inviteOwn.focus({ preventScroll: true });
  inviteResult.hidden = inviteCodeField.hidden = inviteQr.hidden = true;
  inviteUrl.value = inviteCode.value = '';
  inviteExpires.textContent = inviteError.textContent = '';
  inviteQr.width = 0;
  resetCopyInvite();
  resetCopyInviteCode();
  return ++inviteRevision;
}

function renderGrantChoices(list: Element, existing: string[] = [], checked = selectedGrants(list)) {
  const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
  const labels = new Map(Array.from(list.querySelectorAll('input'), input => [input.value, input.parentElement!]));
  for (const [id, label] of labels) if (!agents.some(agent => agent.id === id)) label.remove();
  agents.forEach((agent, index) => {
    const label = labels.get(agent.id) ?? document.createElement('label');
    if (!label.firstChild) {
      const input = document.createElement('input');
      label.className = 'choice';
      input.type = 'checkbox';
      input.value = agent.id;
      input.addEventListener('click', event => { if (input.ariaDisabled === 'true') event.preventDefault(); });
      label.append(input, agent.name);
    }
    const input = label.querySelector('input')!;
    input.checked = checked.includes(agent.id);
    const available = grantable.has(agent.id);
    const granted = existing.includes(agent.id);
    const blocked = !available && !granted && !input.checked;
    input.ariaDisabled = String(blocked);
    input.tabIndex = blocked ? -1 : 0;
    const name = available ? agent.name : `${agent.name} · ${granted ? 'Existing access' : 'Requires verified isolation'}`;
    if (label.lastChild!.textContent !== name) label.lastChild!.textContent = name;
    if (list.children[index] !== label) list.insertBefore(label, list.children[index] ?? null);
  });
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

function renderInviteAgents() {
  renderGrantChoices(inviteAgentList);
  noInviteAgents.hidden = agents.length > 0;
  updateInvite();
}

function syncGrantChoices() {
  renderInviteAgents();
  refreshPeopleDevices();
}

pairForm.addEventListener('submit', async event => {
  event.preventDefault();
  const code = pairCode.value.trim();
  const name = pairName.value.trim();
  if (!code || !name) {
    pairError.textContent = 'Enter a pairing code and device name';
    return;
  }
  pairSubmit.disabled = true;
  pairError.textContent = '';
  try {
    startSession(await api<Device>('/api/pair', { code, name }));
  } catch (error) {
    pairError.textContent = (error as Error).message;
  } finally {
    pairSubmit.disabled = false;
  }
});

function createInstructionRow(profile: Device, id: string) {
  const form = instructionsTemplate.content.firstElementChild!.cloneNode(true) as HTMLFormElement;
  const title = form.querySelector('h3')!;
  const field = form.querySelector('textarea')!;
  const status = form.querySelector('.save-status')!;
  const save = settingsSaveButton(form);
  let saving = false;

  function updateSave() {
    save.ariaDisabled = String(saving || field.value === field.defaultValue);
  }
  function update(agent: AgentInstructions, submitted?: string) {
    if (title.textContent !== agent.name) title.textContent = agent.name;
    if (!saving || submitted !== undefined) setSettingsField(field, agent.instructions, submitted);
    updateSave();
  }

  field.addEventListener('input', () => {
    if (!saving) status.textContent = '';
    updateSave();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (save.ariaDisabled === 'true') return;
    const instructions = field.value;
    saving = true;
    updateSave();
    status.removeAttribute('data-error');
    status.textContent = 'Saving…';
    try {
      const agent = await api<AgentInstructions>('/api/instructions', { id, instructions });
      if (currentDevice !== profile || !form.isConnected) return;
      update(agent, instructions);
      status.textContent = field.value === field.defaultValue ? 'Saved' : '';
    } catch (error) {
      status.setAttribute('data-error', '');
      status.textContent = (error as Error).message;
    } finally {
      saving = false;
      updateSave();
    }
  });
  return { form, update };
}

function pruneInstructions(ids: Set<string>) {
  const active = document.activeElement;
  for (const [id, { form }] of instructionRows) {
    if (ids.has(id)) continue;
    form.remove();
    instructionRows.delete(id);
  }
  if (active && !active.isConnected) document.querySelector<HTMLElement>('#instructions-title')!.focus({ preventScroll: true });
}

function syncMemberSettings(profile: Device) {
  memberAgentIds = new Set(agents.map(({ id }) => id));
  pruneInstructions(memberAgentIds);
  syncAutomationAccess(agents);
  if (settings && settings.agents.some(({ id }) => !memberAgentIds!.has(id))) {
    applySettings({ agents: settings.agents });
    if (settingsSection === 'agents') renderAgentSettings();
  }
  if (settingsSection === 'instructions') void loadInstructions(profile);
}

async function loadInstructions(profile: Device) {
  const request = ++instructionsLoad;
  instructionsStatus.removeAttribute('data-error');
  if (!instructionRows.size) instructionsStatus.textContent = 'Loading instructions…';
  try {
    const result = await api<{ agents: AgentInstructions[] }>('/api/instructions');
    if (currentDevice !== profile || request !== instructionsLoad) return;
    const entries = result.agents.filter(({ id }) => !memberAgentIds || memberAgentIds.has(id));
    pruneInstructions(new Set(entries.map(({ id }) => id)));
    for (const agent of entries) {
      let row = instructionRows.get(agent.id);
      if (!row) {
        row = createInstructionRow(profile, agent.id);
        instructionRows.set(agent.id, row);
        instructionsList.append(row.form);
      }
      row.update(agent);
    }
    instructionsStatus.textContent = entries.length ? '' : 'No agents available';
  } catch (error) {
    if (currentDevice !== profile || request !== instructionsLoad) return;
    instructionsStatus.setAttribute('data-error', '');
    instructionsStatus.textContent = (error as Error).message;
  }
}

function settingsEdited(event: Event) {
  const field = event.target as HTMLInputElement;
  if (!field.name || (event.type === 'change') !== (field instanceof HTMLSelectElement)) return;
  const form = field.closest<HTMLFormElement>('form[data-scope]');
  if (!form) return;
  if (!savingSettings) form.querySelector('.save-status')!.textContent = '';
  updateSettingsSave(form);
}

settingsPage.addEventListener('input', settingsEdited);
settingsPage.addEventListener('change', settingsEdited);

settingsPage.addEventListener('submit', async event => {
  const form = event.target as HTMLFormElement;
  const { scope, id } = form.dataset;
  if (!scope) return;
  event.preventDefault();
  const device = currentDevice;
  if (!device || (!device.admin && scope !== 'models') || savingSettings || settingsSaveButton(form).ariaDisabled === 'true') return;
  const name = form.querySelector<HTMLInputElement>('input[name="name"]');
  const instructions = form.querySelector('textarea');
  const grants = memberAgentIds;
  const submittedName = name?.value;
  const submittedInstructions = instructions?.value;
  const choices = changedModelChoices(form);
  const body = scope === 'global' ? { scope, instructions: submittedInstructions }
    : {
      scope: 'agent', id, ...choices,
      name: submittedName?.trim() !== name?.defaultValue ? submittedName : undefined,
      instructions: submittedInstructions !== instructions?.defaultValue ? submittedInstructions : undefined,
    };
  const forms = settingsPage.querySelectorAll<HTMLFormElement>('form[data-scope]');
  const status = form.querySelector('.save-status')!;
  savingSettings = true;
  forms.forEach(updateSettingsSave);
  status.removeAttribute('data-error');
  status.textContent = 'Saving…';
  try {
    if (!device.admin) {
      const saved = await api<AgentModels>(`/api/models/${encodeURIComponent(id!)}`, choices);
      if (currentDevice !== device || !form.isConnected) return;
      const agent = settings?.agents.find(entry => entry.id === id);
      applyAgentCatalogUpdate(saved);
      if (agent) Object.assign(agent, saved, { image: saved.image, classifier: saved.classifier });
    } else {
      const next = await api<Settings>('/api/settings', body);
      if (currentDevice !== device) return;
      const agent = next.agents.find(entry => entry.id === id);
      if (name) setSettingsField(name, agent!.name, submittedName);
      if (instructions) setSettingsField(instructions, agent?.instructions ?? next.global, submittedInstructions);
      applySettings(next);
    }
    if (settingsSection === 'agents') renderAgentSettings();
    status.textContent = settingsChanged(form) ? '' : 'Saved';
  } catch (error) {
    if (currentDevice !== device) return;
    status.setAttribute('data-error', '');
    status.textContent = (error as Error).message;
  } finally {
    if (currentDevice === device) {
      savingSettings = false;
      if (!loadingSettings) catalogUpdates.clear();
      if (!device.admin && grants !== memberAgentIds && settingsSection === 'agents') void loadSettings(device);
      settingsPage.querySelectorAll<HTMLFormElement>('form[data-scope]').forEach(updateSettingsSave);
    }
  }
});

inviteEmail.addEventListener('input', clearInvite);
inviteForm.addEventListener('change', event => {
  if (event.target === inviteEmail) return;
  if (event.target === inviteType) resetOwnInvite();
  clearInvite();
  renderInviteAgents();
});
inviteForm.addEventListener('submit', async event => {
  event.preventDefault();
  const profile = currentDevice;
  if (!profile?.admin || inviteSubmit.ariaDisabled === 'true') return;
  const own = inviteOwn.checked;
  const admin = own || inviteAdmin.checked;
  const email = own && profile.email ? profile.email : publicInvite() ? inviteEmail.value.trim() : undefined;
  const body = { ...(own ? { own: true } : {}), admin, agents: admin ? [] : selectedGrants(), email };
  const revision = clearInvite();
  creatingInvite = true;
  updateInvite();
  try {
    const { code, expires, origin } = await api<{ code: string; expires: number; origin?: string }>('/api/invite', body);
    if (currentDevice !== profile || revision !== inviteRevision) return;
    if (own) resetOwnInvite();
    const url = new URL('/', origin ?? location.origin);
    url.hash = `pair=${encodeURIComponent(code)}`;
    inviteUrl.value = url.href;
    inviteOwnResult.hidden = !own;
    inviteCode.value = email ? code : '';
    inviteCodeField.hidden = !email;
    inviteExpires.textContent = `Expires: ${new Date(expires).toLocaleString()}`;
    inviteResult.hidden = false;

    const response = await apiResponse('/api/qr', { url: url.href });
    if (response.status === 503) return;
    if (!response.ok) throw new Error((await response.json()).error);
    const image = await createImageBitmap(await response.blob());
    if (currentDevice === profile && revision === inviteRevision) {
      inviteQr.width = image.width;
      inviteQr.height = image.height;
      inviteQr.getContext('2d')!.drawImage(image, 0, 0);
      inviteQr.hidden = false;
    }
    image.close();
  } catch (error) {
    if (currentDevice === profile && revision === inviteRevision) inviteError.textContent = (error as Error).message;
  } finally {
    creatingInvite = false;
    updateInvite();
  }
});

const resetCopyInvite = setupCopy(copyInvite, () => {
  inviteUrl.select();
  return inviteUrl.value;
});
const resetCopyInviteCode = setupCopy(copyInviteCode, () => {
  inviteCode.select();
  return inviteCode.value;
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopTyping();
  else markFinishedRead();
});
window.addEventListener('focus', markFinishedRead);
window.addEventListener('offline', () => clearRecentChats());
window.addEventListener('storage', event => {
  if (currentDevice && event.storageArea === localStorage && (event.key === null || event.key.startsWith(readRunPrefix()))) renderSidebar();
});
prompt.addEventListener('input', () => {
  updateTyping();
  resizePrompt();
  saveOutbox();
  updateSend();
});
function canFocusPrompt(event: Event) {
  const target = event.target;
  return !event.defaultPrevented && !conversation.hidden && !prompt.disabled && !voiceBusy &&
    target instanceof HTMLElement && !target.isContentEditable &&
    !target.closest('input, textarea, select, [role="textbox"]') &&
    !document.querySelector('dialog[open], :popover-open, .picker-menu:not([hidden])');
}

setupKeybindings();
document.addEventListener('keydown', event => {
  if (!currentDevice || settingsSection) return;
  const action = bindingFor(event);
  if (!action || document.querySelector('dialog[open], :popover-open, .picker-menu:not([hidden])')) return;
  if (action === 'record' || action === 'send') {
    const focus = document.activeElement;
    if (conversation.hidden || (focus !== prompt && focus instanceof HTMLElement &&
        (focus.isContentEditable || focus.matches('input, textarea, select, [role="textbox"]')))) return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat && (action === 'record' || action === 'send')) return;
  if (action === 'record') voice.toggleRecording();
  else if (action === 'send') {
    if (send.type === 'submit' && !send.disabled) send.click();
  } else navigate(agentSidebar.keyboardRoute(action === 'next' ? 1 : -1));
}, { capture: true });

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) return;
  if (event.key === ' ' && (event.target as HTMLElement).closest('button, a, summary, [role="button"], #queued-prompts')) return;
  if (canFocusPrompt(event)) prompt.focus({ preventScroll: true });
});

document.addEventListener('paste', event => {
  if (!event.clipboardData || !selected) return;
  const files = clipboardImages(event.clipboardData);
  if (event.target !== prompt) {
    if (!canFocusPrompt(event)) return;
    const text = event.clipboardData.getData('text/plain');
    if (!files.length && !text) return;
    event.preventDefault();
    prompt.focus({ preventScroll: true });
    if (!files.length) {
      prompt.setRangeText(text, prompt.selectionStart, prompt.selectionEnd, 'end');
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
  }
  if (!files.length) return;
  event.preventDefault();
  void attachFiles(files);
});

async function attachFiles(files: File[]) {
  if (!selected || conversation.hidden || prompt.disabled || voiceBusy || attaching.has(outbox)) return;
  const agent = selected;
  const state = outbox;
  const isCurrentDraft = () => outboxes.get(chatKey(agent)) === state;
  attaching.add(state);
  updateSend();
  try {
    const remainingBytes = visionLimit - visionBytes(state.images);
    const remainingSlots = attachmentLimit - state.images.length;
    const prepared = await preparePhotos(files, remainingBytes, remainingSlots);
    if (!isCurrentDraft()) return;
    const images = await saveImages(prepared, state.images);
    if (!isCurrentDraft()) {
      void deleteImages(images);
      return;
    }
    state.images.push(...images);
    state.error = '';
  } catch (error) {
    state.error = error instanceof Error ? error.message : 'Could not prepare attachments';
  } finally {
    attaching.delete(state);
    if (isCurrentDraft()) saveOutbox(agent, state);
    if (outbox === state) updateDraftImages();
  }
}
prompt.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') return prompt.blur();
  if (event.key !== 'Enter' || event.shiftKey || matchMedia('(pointer: coarse)').matches) return;
  event.preventDefault();
  if (!voiceBusy && !send.disabled && send.type === 'submit') composer.requestSubmit();
});
send.addEventListener('click', () => {
  if (send.type !== 'button' || live?.readyState !== WebSocket.OPEN) return;
  const run = activeRun();
  if (run) live.send(JSON.stringify({ type: 'control', id: run.id, action: 'stop' }));
});
composer.addEventListener('submit', event => {
  event.preventDefault();
  if (send.disabled || live?.readyState !== WebSocket.OPEN) return;
  if (voice.recording) return voice.send();
  saveOutbox();
  submitDraft(selected!, outbox);
});

function submitDraft(agent: Chat, state: Outbox) {
  if (attaching.has(state) || imageLimit(state.images) || state.newThread && state.pending.length) return;
  const text = state.draft.trim();
  if (!text && !state.images.length) return;
  const request: Submission = {
    type: 'submit', id: state.newThread ? agent.thread! : crypto.randomUUID(),
    text, newThread: state.newThread, options: state.options, recipient: state.recipient,
  };
  state.recipient = undefined;
  state.options = undefined;
  if (state.images.length) request.images = state.images;
  state.pending.push(request);
  state.images = [];
  state.draft = state.error = '';
  if (state === outbox) {
    runs.reset();
    stopTyping();
    prompt.value = '';
    prompt.blur();
    updateDraftImages();
  }
  saveOutbox(agent, state);
  if (state === outbox && live) return sendSubmission(request, live);

  // A voice send can finish after navigation. Deliver it only to the original chat.
  let sent = false;
  const close = connect(livePath(agent, state), (data, socket) => {
    const message: ServerMessage = JSON.parse(data);
    if (outboxes.get(chatKey(agent)) !== state || !state.pending.includes(request)) return close();
    if (message.type === 'view' && chatView(message, agent, state) && !sent) {
      sent = true;
      sendSubmission(request, socket, agent, state);
    } else if (message.type === 'threadError' && message.thread === agent.thread) {
      completeSubmission(request.id, message.message, agent, state);
      close();
    } else if ((message.type === 'ack' || message.type === 'error') && message.id === request.id) {
      completeSubmission(request.id, message.type === 'error' ? message.message : undefined, agent, state);
      close();
    } else if (message.type === 'offline') close();
  }, () => close());
}

function navigate(path: string) {
  if (path !== location.pathname + location.search) history.pushState(null, '', path);
  syncRoute();
}

document.addEventListener('click', event => {
  if (event.defaultPrevented || event.button) return;
  const target = event.target as Element;
  const route = target.closest<HTMLButtonElement>('button[data-route]')?.dataset.route;
  if (route) {
    if (event.ctrlKey || event.metaKey) window.open(route, '_blank', 'noopener');
    else navigate(route);
    return;
  }
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = target.closest<HTMLAnchorElement>('.thread-card, #settings a[href^="/c/"], #settings a[href^="/settings/"], #model-info a');
  if (!link) return;
  event.preventDefault();
  navigate(link.pathname + link.search);
});
window.addEventListener('popstate', () => {
  readPairLink();
  if (currentDevice) syncRoute();
});

async function loadSession() {
  retrySession.disabled = true;
  try {
    const profile = await api<Device | null>('/api/me');
    retrySession.hidden = accessSignIn.hidden = true;
    if (profile) startSession(profile);
    else showPairing();
  } catch (error) {
    retrySession.hidden = false;
    console.error(error);
  } finally {
    retrySession.disabled = false;
  }
}

retrySession.addEventListener('click', loadSession);
readPairLink();
await loadSession();
