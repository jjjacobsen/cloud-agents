import { enhanceSelect, refreshSelect } from './controls.ts';

const shortcutKey = 'cloud-agents-voice-shortcut';
const deviceKey = 'cloud-agents-voice-device';
const maxBytes = 24 * 1024 * 1024;
const maxDuration = 10 * 60 * 1000;
const formats = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'];

const getVoiceShortcut = () => localStorage.getItem(shortcutKey) ?? '';
const getVoiceDevice = () => localStorage.getItem(deviceKey) ?? '';
const setVoiceShortcut = (shortcut: string) => localStorage.setItem(shortcutKey, shortcut);
const setVoiceDevice = (deviceId: string) => localStorage.setItem(deviceKey, deviceId);

function shortcutFor(event: KeyboardEvent): string {
  const { ctrlKey, altKey, shiftKey, metaKey } = event;
  if (!(ctrlKey || altKey || metaKey) || event.isComposing || event.getModifierState('AltGraph')) return '';
  const key = event.key === ' ' ? 'Space' : /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code)?.[1]
    ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  if (!/^(?:[A-Z0-9]|Space|Enter|Escape|F(?:[1-9]|1\d|2[0-4])|Arrow(?:Up|Down|Left|Right))$/.test(key)) return '';
  return [ctrlKey && 'Ctrl', altKey && 'Alt', shiftKey && 'Shift', metaKey && 'Meta', key].filter(Boolean).join('+');
}

type VoiceDraft = { agentId: string; insert: (text: string) => void };

type Capture = {
  controller: AbortController;
  draft: VoiceDraft;
  stream?: MediaStream;
  audio?: AudioContext;
  recorder?: MediaRecorder;
  frame?: number;
  timer?: number;
  clock?: { started: number; interval: number };
};

type Stage = 'idle' | 'opening' | 'recording' | 'transcribing';

const icons = {
  mic: '<rect x="7.5" y="2" width="5" height="10" rx="2.5"/><path d="M5 9.5v1a5 5 0 0 0 10 0v-1M10 15.5V18m-2 0h4"/>',
  stop: '<rect x="5.5" y="5.5" width="9" height="9" rx="1" fill="currentColor" stroke="none"/>',
  cancel: '<path d="m5 5 10 10M15 5 5 15"/>',
};

function icon(button: HTMLButtonElement, shape: keyof typeof icons | null, label: string) {
  button.innerHTML = shape ? `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">${icons[shape]}</svg>` : '';
  button.setAttribute('aria-label', label);
  button.title = label;
}

function voiceButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'voice-control';
  return button;
}

async function checkModel(signal: AbortSignal) {
  const response = await fetch('/api/voice/prepare', { method: 'POST', credentials: 'same-origin', signal });
  if (!response.ok) throw new Error('Could not check the voice model');
  const { state } = await response.json();
  if (state === 'ready') return;
  if (state === 'missing') throw new Error('Set up the model in Settings → Voice');
  if (state === 'downloading') throw new Error('The voice model is downloading');
  throw new Error('Voice transcription is unavailable');
}

function stopTracks(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
}

function release(capture: Capture) {
  if (capture.stream) {
    stopTracks(capture.stream);
    capture.stream = undefined;
  }
  if (capture.audio) {
    void capture.audio.close();
    capture.audio = undefined;
  }
  if (capture.frame !== undefined) cancelAnimationFrame(capture.frame);
  clearTimeout(capture.timer);
  clearInterval(capture.clock?.interval);
}

export function setupVoice(prompt: HTMLTextAreaElement, send: HTMLButtonElement, options: {
  captureDraft: () => VoiceDraft;
  returnToAgent: (id: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  const toggle = voiceButton();
  const returnButton = voiceButton();
  returnButton.classList.add('voice-return');
  document.body.append(returnButton);
  const discard = voiceButton();
  icon(discard, 'cancel', 'Discard recording');
  const activity = document.createElement('div');
  activity.className = 'voice-activity';
  const wave = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  wave.setAttribute('viewBox', '0 0 180 16');
  wave.setAttribute('preserveAspectRatio', 'none');
  wave.setAttribute('aria-hidden', 'true');
  wave.classList.add('voice-wave');
  const bars = document.createElementNS(wave.namespaceURI, 'path');
  wave.append(bars);
  const elapsed = document.createElement('span');
  elapsed.className = 'voice-elapsed';
  elapsed.setAttribute('role', 'timer');
  activity.append(discard, wave, elapsed);
  send.before(activity, toggle);
  const status = document.createElement('p');
  status.className = 'voice-status';
  status.setAttribute('role', 'status');
  send.after(status);

  let active: Capture | undefined;
  let stage: Stage = 'idle';
  let visibleAgent: string | undefined;
  let busy = false;
  const labels = { idle: '', opening: 'Opening microphone…', recording: 'Recording…', transcribing: 'Transcribing…' };

  function show(stageNext: Stage) {
    stage = stageNext;
    const here = Boolean(active && active.draft.agentId === visibleAgent);
    const shown = here ? stage : 'idle';
    const focus = document.activeElement;
    toggle.dataset.stage = shown;
    toggle.disabled = !visibleAgent || Boolean(active && !here) || shown === 'transcribing';
    if (shown === 'recording') icon(toggle, 'stop', 'Stop recording');
    else if (shown === 'idle') icon(toggle, 'mic', 'Record voice');
    else if (shown === 'opening') icon(toggle, 'cancel', 'Cancel microphone request');
    else icon(toggle, null, labels.transcribing);
    activity.hidden = shown !== 'recording' && shown !== 'transcribing';
    if (shown === 'transcribing' && focus === toggle) discard.focus({ preventScroll: true });
    else if (activity.hidden && focus === discard) toggle.focus({ preventScroll: true });
    status.removeAttribute('data-error');
    status.textContent = labels[shown];
    returnButton.hidden = !active || here;
    if (!returnButton.hidden) {
      returnButton.dataset.stage = stage;
      icon(returnButton, 'mic', `${labels[stage]} Return to chat`);
    }
    if (busy !== here) options.onBusy(busy = here);
  }

  function showAgent(id?: string) {
    if (visibleAgent === id) return;
    visibleAgent = id;
    show(stage);
  }

  function cancel() {
    const capture = active;
    active = undefined;
    if (capture) {
      capture.controller.abort();
      if (capture.recorder?.state === 'recording') capture.recorder.stop();
      release(capture);
    }
    show('idle');
  }

  function fail(capture: Capture, error: unknown) {
    if (active !== capture) return;
    cancel();
    if (capture.draft.agentId !== visibleAgent) return;
    status.setAttribute('data-error', '');
    status.textContent = (error as Error).message;
  }

  function draw(capture: Capture, stream: MediaStream) {
    const audio = capture.audio;
    if (!audio) return;
    const analyser = audio.createAnalyser();
    analyser.fftSize = 256;
    audio.createMediaStreamSource(stream).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    const count = Math.max(1, Math.floor((wave.clientWidth || 180) / 5));
    wave.setAttribute('viewBox', `0 0 ${count * 5} 16`);
    const levels = Array<number>(count).fill(1);
    let last = -Infinity;
    const tick = (now: number) => {
      if (!activity.hidden && now - last >= 60) {
        last = now;
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
        levels.shift();
        levels.push(Math.min(6.5, 1 + 22 * Math.sqrt(sum / samples.length)));
        bars.setAttribute('d', levels.map((level, i) => `M${2.5 + i * 5} ${8 - level}V${8 + level}`).join(''));
      }
      capture.frame = requestAnimationFrame(tick);
    };
    tick(performance.now());
  }

  function showElapsed(ms: number) {
    const seconds = Math.floor(ms / 1000);
    elapsed.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }

  function finishRecording(capture: Capture) {
    if (stage !== 'recording') return;
    showElapsed(performance.now() - capture.clock!.started);
    release(capture);
    show('transcribing');
  }

  async function transcribe(capture: Capture, chunks: Blob[], mime: string) {
    finishRecording(capture);
    try {
      if (!chunks.length) throw new Error('No audio was recorded');
      const response = await fetch('/api/voice/transcribe', {
        method: 'POST', credentials: 'same-origin', signal: capture.controller.signal,
        headers: { 'Content-Type': mime }, body: new Blob(chunks, { type: mime }),
      });
      const result: { text: string } | { error: string } = await response.json();
      if (active !== capture) return;
      if ('error' in result) throw new Error(result.error);
      if (!response.ok) throw new Error('Could not transcribe audio');
      if (!result.text) throw new Error('No speech detected');
      capture.draft.insert(result.text);
      cancel();
    } catch (error) {
      fail(capture, error);
    }
  }

  function stop() {
    if (active?.recorder?.state !== 'recording') return;
    active.recorder.stop();
    finishRecording(active);
  }

  async function start() {
    if (!visibleAgent || active) return;
    const capture: Capture = { controller: new AbortController(), draft: options.captureDraft() };
    active = capture;
    show('opening');
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('This browser cannot record audio');
      const device = getVoiceDevice();
      if (typeof AudioContext !== 'undefined') capture.audio = new AudioContext();
      // Start the microphone request in the gesture, but wait for the model before recording.
      const media = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, deviceId: device ? { exact: device } : undefined } }).then(stream => {
        if (active === capture) capture.stream = stream;
        else stopTracks(stream);
        return stream;
      }, (error: DOMException) => {
        if (error.name === 'NotAllowedError') throw new Error('Microphone access was not granted');
        if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new Error('Microphone not found');
        throw new Error('Could not open the microphone');
      });
      // A suspended analyser must not block audio recording.
      if (capture.audio?.state === 'suspended') void capture.audio.resume();
      const [stream] = await Promise.all([media, checkModel(capture.controller.signal)]);
      if (active !== capture) return;
      const format = formats.find(type => MediaRecorder.isTypeSupported(type));
      const recorder = capture.recorder = new MediaRecorder(stream, { mimeType: format ?? '', audioBitsPerSecond: 48000 });
      const chunks: Blob[] = [];
      let bytes = 0;
      const { signal } = capture.controller;
      recorder.addEventListener('dataavailable', event => {
        bytes += event.data.size;
        if (bytes > maxBytes) fail(capture, new Error('Recording exceeds 24 MiB'));
        else if (event.data.size) chunks.push(event.data);
      }, { signal });
      recorder.addEventListener('error', () => fail(capture, new Error('Could not record audio')), { signal });
      recorder.addEventListener('stop', () => void transcribe(capture, chunks, chunks[0]?.type || recorder.mimeType), { signal, once: true });
      recorder.start(1000);
      const started = performance.now();
      showElapsed(0);
      capture.clock = { started, interval: window.setInterval(() => showElapsed(performance.now() - started), 1000) };
      capture.timer = window.setTimeout(stop, maxDuration);
      show('recording');
      draw(capture, stream);
    } catch (error) {
      fail(capture, error);
    }
  }

  function activate() {
    if (stage === 'idle') void start();
    else if (stage === 'recording') stop();
    else cancel();
  }

  function returnToOrigin() {
    if (!active) return;
    options.returnToAgent(active.draft.agentId);
    (stage === 'transcribing' ? discard : toggle).focus({ preventScroll: true });
  }

  show('idle');
  for (const button of [toggle, discard]) {
    button.addEventListener('pointerdown', event => {
      if (document.activeElement === prompt) event.preventDefault();
    });
  }
  toggle.addEventListener('click', activate);
  discard.addEventListener('click', cancel);
  returnButton.addEventListener('click', returnToOrigin);
  document.addEventListener('keydown', event => {
    if (!visibleAgent || event.defaultPrevented) return;
    const focus = document.activeElement;
    if (focus !== prompt && focus instanceof HTMLElement && (focus.isContentEditable || focus.matches('input, textarea, select, [role="textbox"]'))) return;
    const shortcut = shortcutFor(event);
    if (!shortcut || shortcut !== getVoiceShortcut()) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    if (active && active.draft.agentId !== visibleAgent) returnToOrigin();
    else activate();
  }, { capture: true });
  window.addEventListener('pagehide', cancel);
  return { cancel, showAgent, get agentId() { return active?.draft.agentId; } };
}

const microphone = document.querySelector<HTMLSelectElement>('#voice-device')!;
const detect = document.querySelector<HTMLButtonElement>('#voice-detect')!;
const deviceError = document.querySelector<HTMLElement>('#voice-device-error')!;
const shortcut = document.querySelector<HTMLButtonElement>('#voice-shortcut')!;
const clear = document.querySelector<HTMLButtonElement>('#voice-clear')!;
const download = document.querySelector<HTMLButtonElement>('#voice-download')!;
const modelStatus = document.querySelector<HTMLElement>('#voice-model')!;
enhanceSelect(microphone);

async function listMicrophones(requestAccess: boolean) {
  deviceError.hidden = true;
  try {
    if (requestAccess) stopTracks(await navigator.mediaDevices.getUserMedia({ audio: true }));
    const devices = await navigator.mediaDevices.enumerateDevices();
    const options = devices.filter(item => item.kind === 'audioinput' && item.deviceId && item.deviceId !== 'default')
      .map((item, index) => new Option(item.label || `Microphone ${index + 1}`, item.deviceId));
    const preferred = getVoiceDevice();
    if (preferred && !options.some(item => item.value === preferred)) options.push(new Option('Saved microphone unavailable', preferred));
    microphone.replaceChildren(new Option('System default', ''), ...options);
    microphone.value = preferred;
    refreshSelect(microphone);
  } catch {
    deviceError.textContent = 'Allow microphone access in your browser to detect inputs';
    deviceError.hidden = false;
  }
}

detect.onclick = () => void listMicrophones(true);
microphone.onchange = () => setVoiceDevice(microphone.value);

function renderShortcut() {
  shortcut.textContent = getVoiceShortcut() || 'Set shortcut';
  clear.hidden = !getVoiceShortcut();
}

shortcut.onclick = () => {
  shortcut.focus();
  shortcut.textContent = 'Press Ctrl, Alt or Meta + a key';
  shortcut.onkeydown = event => {
    if (event.key === 'Tab') return;
    event.preventDefault();
    const value = shortcutFor(event);
    if (value && !event.repeat) setVoiceShortcut(value);
    if (value || event.key === 'Escape') shortcut.blur();
  };
};
shortcut.onblur = () => {
  shortcut.onkeydown = null;
  renderShortcut();
};
clear.onclick = () => {
  setVoiceShortcut('');
  renderShortcut();
};

type VoiceState = 'missing' | 'ready' | 'downloading' | 'unavailable';
let poll: number | undefined;
async function modelState(admin: boolean, install = false) {
  clearTimeout(poll);
  download.hidden = true;
  modelStatus.removeAttribute('data-error');
  modelStatus.textContent = install ? 'Downloading…' : 'Checking model…';
  try {
    const response = await fetch(install ? '/api/voice/download' : '/api/voice', { method: install ? 'POST' : 'GET' });
    const { state, error }: { state: VoiceState; error?: string } = await response.json();
    if (!response.ok) throw new Error(error);
    modelStatus.textContent = {
      missing: admin ? 'Not downloaded' : 'Ask an administrator to download the model',
      downloading: 'Downloading…', ready: 'Downloaded', unavailable: 'Voice tools unavailable on the web server',
    }[state];
    download.hidden = !admin || state !== 'missing';
    if (state === 'downloading' && modelStatus.getClientRects().length) poll = window.setTimeout(() => void modelState(admin), 3000);
  } catch (error) {
    modelStatus.textContent = (error as Error).message;
    modelStatus.setAttribute('data-error', '');
    download.hidden = !admin || !install;
  }
}

download.onclick = () => void modelState(true, true);

export function showVoiceSettings(admin: boolean) {
  renderShortcut();
  void listMicrophones(false);
  void modelState(admin);
}
