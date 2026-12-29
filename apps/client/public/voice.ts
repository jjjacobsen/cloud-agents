import { enhanceSelect, refreshSelect } from './controls.ts';

const shortcutKey = 'cloud-agents-voice-shortcut';
const deviceKey = 'cloud-agents-voice-device';
const maxBytes = 64 * 1024 * 1024;
export const maxDuration = 60 * 60 * 1000;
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

type VoiceDraft = { agentId: string; insert: (text: string, send: boolean) => void };

type Capture = {
  controller: AbortController;
  draft: VoiceDraft;
  stream?: MediaStream;
  audio?: AudioContext;
  recorder?: MediaRecorder;
  background?: ReturnType<typeof backgroundTranscription>;
  transcript?: Promise<string>;
  send?: boolean;
  interrupted?: boolean;
  frame?: number;
  timer?: number;
  clock?: { started: number; wallStarted: number; interval: number };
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

export async function checkModel(signal: AbortSignal) {
  const response = await fetch('/api/voice/prepare', { method: 'POST', credentials: 'same-origin', signal }).catch(() => undefined);
  const result = response?.ok ? await response.json().catch(() => undefined) : undefined;
  signal.throwIfAborted();
  if (!result?.state) throw new Error('Could not check the voice model. Try again');
  if (result.state === 'ready') return;
  if (result.state === 'missing') throw new Error('Set up the model in Settings → Voice');
  if (result.state === 'downloading') throw new Error('The voice model is downloading');
  throw new Error('Voice transcription is unavailable');
}

function waitToRetry(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 2000);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function requestTranscript(signal: AbortSignal, mime: string, body: Blob | Float32Array<ArrayBuffer>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    const response = await fetch('/api/voice/transcribe', {
      method: 'POST', credentials: 'same-origin', redirect: 'error', signal,
      headers: { 'Content-Type': mime }, body,
    }).catch(() => undefined);
    // A restart can close the response after only the keepalive whitespace.
    const result: { text?: unknown; error?: unknown } | undefined = await response?.json().catch(() => undefined);
    signal.throwIfAborted();
    if (response?.status !== 502 && response?.status !== 504 && typeof result?.error === 'string' && result.error) {
      throw new Error(result.error);
    }
    if (response?.ok && typeof result?.text === 'string') return result.text.trim();
    if (response && !response.ok && response.status !== 408 && response.status < 500) throw new Error('Could not transcribe this recording');
    if (attempt === 0) await waitToRetry(signal);
  }
  throw new Error('Voice transcription was interrupted. Try recording again');
}

export function withDeadline(work: Promise<boolean>, ms: number) {
  let timer: number;
  const timeout = new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export function loadProcessor(audio?: AudioContext) {
  if (!audio?.audioWorklet || typeof AudioWorkletNode === 'undefined') return false;
  return withDeadline(audio.audioWorklet.addModule('/voice-processor.js').then(() => true, () => false), 2000);
}

function backgroundTranscription(audio: AudioContext, source: MediaStreamAudioSourceNode, signal: AbortSignal, onLimit: () => void) {
  const node = new AudioWorkletNode(audio, 'voice-capture', {
    channelCount: 1,
    channelCountMode: 'explicit',
    processorOptions: { maxSamples: audio.sampleRate * maxDuration / 1000 },
  });
  // Pull the worklet from the output graph. It outputs silence, not the microphone input.
  node.connect(audio.destination);
  source.connect(node);
  const mime = `audio/f32le;rate=${audio.sampleRate}`;
  const uploads = new AbortController();
  const queue: Float32Array<ArrayBuffer>[] = [];
  const parts: string[] = [];
  let draining: Promise<void> | undefined;
  let failed = false;
  let done = false;
  let frames = 0;
  let resolveFlush!: (ok: boolean) => void;
  const flushed = new Promise<boolean>(resolve => { resolveFlush = resolve; });

  function disconnect() {
    source.disconnect(node);
    node.disconnect();
    node.port.close();
  }

  function invalidate() {
    if (failed) return;
    failed = true;
    uploads.abort();
    queue.length = 0;
    parts.length = 0;
    if (!done) disconnect();
    resolveFlush(false);
  }

  async function drain() {
    try {
      while (queue.length) {
        const text = await requestTranscript(uploads.signal, mime, queue.shift()!);
        if (text && !failed) parts.push(text);
      }
    } catch {
      invalidate();
    } finally {
      draining = undefined;
    }
  }

  node.port.onmessage = ({ data }: MessageEvent<Float32Array<ArrayBuffer> | 'done' | 'gap' | 'limit'>) => {
    if (failed) return;
    if (data === 'done' || data === 'limit') {
      done = true;
      disconnect();
      resolveFlush(true);
      if (data === 'limit') onLimit();
    } else if (data === 'gap' || queue.length >= 6) {
      // Bound queued PCM if transcription cannot keep up. The recorder still has all the audio.
      invalidate();
    } else {
      frames += data.length;
      queue.push(data);
      draining ??= drain();
    }
  };
  node.addEventListener('processorerror', invalidate, { signal });
  audio.addEventListener('statechange', () => {
    if (!done && audio.state !== 'running') invalidate();
  }, { signal });
  signal.addEventListener('abort', invalidate, { once: true });

  return {
    invalidate,
    async flush(duration: number) {
      if (failed) return;
      if (!done) node.port.postMessage('flush');
      if (!(await withDeadline(flushed, 1000)) || frames / audio.sampleRate + 1 < duration / 1000) invalidate();
    },
    async result() {
      // Let the in-flight request finish before starting the full-recording fallback.
      await draining;
      return parts.join(' ');
    },
  };
}

export function openVoiceMicrophone() {
  const device = getVoiceDevice();
  return navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, deviceId: device ? { exact: device } : undefined } }).catch((error: DOMException) => {
    if (error.name === 'NotAllowedError') throw new Error('Microphone access was not granted');
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') throw new Error('Microphone not found');
    throw new Error('Could not open the microphone');
  });
}

export function stopTracks(stream: MediaStream) {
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
}

function stopActivity(capture: Capture) {
  if (capture.frame !== undefined) cancelAnimationFrame(capture.frame);
  clearTimeout(capture.timer);
  clearInterval(capture.clock?.interval);
}

export function setupVoice(prompt: HTMLTextAreaElement, send: HTMLButtonElement, options: {
  captureDraft: () => VoiceDraft;
  returnToAgent: (id: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  voiceSettings ??= bindVoiceSettings();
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
  const interruptedDrafts = new Set<string>();
  let busy = false;
  let recordingHere = false;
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
    else if (shown === 'opening') icon(toggle, 'mic', 'Cancel microphone request');
    else icon(toggle, null, labels.transcribing);
    activity.hidden = shown !== 'recording' && shown !== 'transcribing';
    if (shown === 'transcribing' && focus === toggle) discard.focus({ preventScroll: true });
    else if (activity.hidden && focus === discard) toggle.focus({ preventScroll: true });
    status.removeAttribute('data-error');
    status.textContent = labels[shown];
    if (shown === 'recording' && active?.interrupted) {
      status.setAttribute('data-error', '');
      status.textContent = active.stream?.getAudioTracks()[0].muted
        ? 'Microphone paused. Stop to keep the recorded part.'
        : 'Recording resumed. Check the draft for missing words.';
    }
    if (shown === 'idle' && visibleAgent && interruptedDrafts.has(visibleAgent)) {
      status.setAttribute('data-error', '');
      status.textContent = 'Recording was interrupted. Check the draft before sending.';
    }
    returnButton.hidden = !active || here;
    if (!returnButton.hidden) {
      returnButton.dataset.stage = stage;
      icon(returnButton, 'mic', `${labels[stage]} Return to chat`);
    }
    const recording = shown === 'recording';
    if (busy !== here || recordingHere !== recording) {
      busy = here;
      recordingHere = recording;
      options.onBusy(busy);
    }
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
      if (capture.recorder && capture.recorder.state !== 'inactive') capture.recorder.stop();
      stopActivity(capture);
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

  function draw(capture: Capture, analyser: AnalyserNode) {
    analyser.fftSize = 256;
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

  function recordingDuration(capture: Capture) {
    const { started, wallStarted } = capture.clock!;
    // Some browsers pause the monotonic clock during system sleep.
    return Math.max(performance.now() - started, Date.now() - wallStarted);
  }

  function finishRecording(capture: Capture) {
    if (stage !== 'recording') return;
    const duration = Math.min(recordingDuration(capture), maxDuration);
    showElapsed(duration);
    stopActivity(capture);
    if (capture.interrupted) capture.background?.invalidate();
    const background = capture.interrupted ? undefined : capture.background;
    if (background) {
      capture.transcript = background.flush(duration).then(() => {
        release(capture);
        return background.result();
      });
    } else release(capture);
    show('transcribing');
  }

  async function transcribe(capture: Capture, chunks: Blob[], mime: string) {
    if (stage === 'recording') capture.interrupted = true;
    finishRecording(capture);
    if (capture.interrupted && document.hidden) {
      // Keep the final chunks in memory until the browser can run the upload.
      const resume = () => {
        if (document.hidden) return;
        document.removeEventListener('visibilitychange', resume);
        void transcribe(capture, chunks, mime);
      };
      document.addEventListener('visibilitychange', resume, { signal: capture.controller.signal });
      return;
    }
    let text: string;
    try {
      text = capture.interrupted ? '' : await capture.transcript ?? '';
      if (active !== capture) return;
      if (!text) {
        if (!chunks.length) throw new Error('No audio was recorded');
        text = await requestTranscript(capture.controller.signal, mime, new Blob(chunks, { type: mime }));
      }
      if (!text) throw new Error('No speech detected');
    } catch (error) {
      fail(capture, error);
      return;
    }
    if (active !== capture) return;
    if (capture.interrupted) interruptedDrafts.add(capture.draft.agentId);
    cancel();
    capture.draft.insert(text, capture.send === true && !capture.interrupted);
  }

  function stop(capture: Capture, send = false) {
    if (active !== capture || stage !== 'recording') return;
    capture.send = send && recordingDuration(capture) < maxDuration;
    const recorder = capture.recorder!;
    if (recorder.state !== 'inactive') recorder.stop();
    finishRecording(capture);
  }

  function stopAtLimit(capture: Capture) {
    capture.send = false;
    stop(capture);
  }

  async function start() {
    if (!visibleAgent || active) return;
    const capture: Capture = { controller: new AbortController(), draft: options.captureDraft() };
    active = capture;
    show('opening');
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('This browser cannot record audio');
      try {
        if (typeof AudioContext !== 'undefined') capture.audio = new AudioContext();
      } catch {
        // MediaRecorder does not need a working audio context.
      }
      // Start the microphone request in the gesture, but wait for the model before recording.
      const media = openVoiceMicrophone().then(stream => {
        if (active === capture) capture.stream = stream;
        else stopTracks(stream);
        return stream;
      });
      // A suspended analyser must not block audio recording.
      if (capture.audio?.state === 'suspended') void capture.audio.resume().catch(() => {});
      const [stream, , processorReady] = await Promise.all([media, checkModel(capture.controller.signal), loadProcessor(capture.audio)]);
      if (active !== capture) return;
      const format = formats.find(type => MediaRecorder.isTypeSupported(type));
      const recorder = capture.recorder = new MediaRecorder(stream, { mimeType: format ?? '', audioBitsPerSecond: 48000 });
      const chunks: Blob[] = [];
      let bytes = 0;
      const { signal } = capture.controller;
      recorder.addEventListener('dataavailable', ({ data }) => {
        const keep = Math.min(data.size, maxBytes - bytes);
        // Keep the fallback prefix even if a delayed event crosses the upload limit.
        if (keep) chunks.push(keep === data.size ? data : data.slice(0, keep, data.type));
        bytes += keep;
        // Stop before the cap so the recorder can finish the container for fallback decoding.
        if (bytes >= maxBytes - 1024 * 1024 && stage === 'recording') stopAtLimit(capture);
        else if (keep < data.size) capture.send = false;
        else if (recordingDuration(capture) >= maxDuration) stop(capture);
      }, { signal });
      // MediaRecorder delivers the last data and stop events after an error.
      recorder.addEventListener('error', () => {
        capture.interrupted = true;
        stop(capture);
      }, { signal });
      const [track] = stream.getAudioTracks();
      function checkCapture() {
        if (active !== capture || stage !== 'recording') return;
        if (track.readyState === 'ended' || recorder.state === 'inactive') {
          capture.interrupted = true;
          stop(capture);
          return;
        }
        if (recordingDuration(capture) >= maxDuration) return stopAtLimit(capture);
        if (track.muted || recorder.state === 'paused') capture.interrupted = true;
        if (document.hidden) return;
        if (!track.muted && recorder.state === 'paused') recorder.resume();
        if (capture.audio && capture.audio.state !== 'running') void capture.audio.resume().catch(() => {});
        if (capture.interrupted) show('recording');
      }
      for (const event of ['mute', 'unmute', 'ended']) track.addEventListener(event, checkCapture, { signal });
      recorder.addEventListener('pause', checkCapture, { signal });
      document.addEventListener('visibilitychange', checkCapture, { signal });
      window.addEventListener('pageshow', checkCapture, { signal });
      recorder.addEventListener('stop', () => void transcribe(capture, chunks, chunks[0]?.type || recorder.mimeType), { signal, once: true });
      const audio = capture.audio;
      let analyser: AnalyserNode | undefined;
      if (audio) {
        try {
          const source = audio.createMediaStreamSource(stream);
          analyser = audio.createAnalyser();
          source.connect(analyser);
          if (processorReady && audio.state === 'running') capture.background = backgroundTranscription(audio, source, signal, () => stopAtLimit(capture));
        } catch {
          // Keep the MediaRecorder path if this browser cannot start the audio graph.
        }
      }
      recorder.start(1000);
      const started = performance.now();
      showElapsed(0);
      capture.clock = { started, wallStarted: Date.now(), interval: window.setInterval(() => {
        const duration = recordingDuration(capture);
        if (duration >= maxDuration) stop(capture);
        else showElapsed(duration);
      }, 1000) };
      capture.timer = window.setTimeout(() => stop(capture), maxDuration);
      show('recording');
      if (analyser) draw(capture, analyser);
      checkCapture();
    } catch (error) {
      fail(capture, error);
    }
  }

  function activate() {
    if (stage === 'idle') void start();
    else if (stage === 'recording') stop(active!);
    else if (stage === 'opening') cancel();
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
  function dismissWarning() {
    if (visibleAgent && interruptedDrafts.delete(visibleAgent) && stage === 'idle') show('idle');
  }
  prompt.addEventListener('input', dismissWarning);
  send.addEventListener('click', dismissWarning);
  toggle.addEventListener('click', activate);
  discard.addEventListener('click', cancel);
  returnButton.addEventListener('click', returnToOrigin);
  document.addEventListener('keydown', event => {
    if (!visibleAgent || event.defaultPrevented || document.querySelector('.feedback-dialog[open]')) return;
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
  window.addEventListener('pagehide', event => {
    if (!event.persisted) cancel();
  });
  return {
    cancel() { interruptedDrafts.clear(); cancel(); },
    showAgent,
    send() { if (recordingHere) stop(active!, true); },
    get recording() { return recordingHere; },
    get agentId() { return active?.draft.agentId; },
  };
}

let voiceSettings: ReturnType<typeof bindVoiceSettings> | undefined;

function bindVoiceSettings() {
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
  return (admin: boolean) => {
    renderShortcut();
    void listMicrophones(false);
    void modelState(admin);
  };
}

export function showVoiceSettings(admin: boolean) {
  (voiceSettings ??= bindVoiceSettings())(admin);
}
