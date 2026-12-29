import { checkModel, loadProcessor, maxDuration, openVoiceMicrophone, requestTranscript, stopTracks, withDeadline } from './voice.ts';

export type View = 'browser' | 'device' | 'terminal';

export async function startFeedbackVoice(
  onText: (text: string, kind: View) => void,
  onStatus: (message: string) => void,
  onError: (message: string) => void,
  getView: () => View,
  onLevel: (level: number) => void,
): Promise<{ stop: () => Promise<void>; cancel: () => void; split: () => void }> {
  const controller = new AbortController();
  const { signal } = controller;
  const queue: { clip: Float32Array<ArrayBuffer>; kind: View }[] = [];
  const pendingSplits: View[] = [];
  let stream: MediaStream | undefined;
  let audio: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let mime: string;
  let timer: number | undefined;
  let closing: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let done = false;
  let speaking = false;
  let resolveFlush!: (ok: boolean) => void;
  const flushed = new Promise<boolean>(resolve => { resolveFlush = resolve; });

  function release() {
    if (closing) return closing;
    clearInterval(timer);
    if (node) {
      node.port.onmessage = null;
      node.port.close();
      node.disconnect();
      node = undefined;
    }
    source?.disconnect();
    source = undefined;
    if (stream) stopTracks(stream);
    stream = undefined;
    const context = audio;
    audio = undefined;
    closing = context && context.state !== 'closed' ? context.close() : Promise.resolve();
    onLevel(0);
    return closing;
  }

  function split() {
    if (!node || done) return;
    pendingSplits.push(getView());
    node.port.postMessage('split');
  }

  function cancel() {
    if (signal.aborted) return;
    controller.abort();
    queue.length = 0;
    resolveFlush(false);
    void release();
  }

  function fail(error: unknown) {
    if (signal.aborted) return;
    cancel();
    onError(error instanceof Error ? error.message : 'Could not record feedback');
  }

  async function drain() {
    try {
      while (queue.length) {
        const { clip, kind } = queue.shift()!;
        if (!stopping) onStatus('Transcribing…');
        const text = await requestTranscript(signal, mime, clip);
        if (!stopping && !signal.aborted && !queue.length) onStatus(speaking ? 'Recording…' : 'Listening…');
        if (text && !signal.aborted) onText(text, kind);
      }
    } catch (error) {
      fail(error);
    } finally {
      draining = undefined;
    }
  }

  function finish(limit = false) {
    return stopping ??= Promise.resolve().then(async () => {
      if (signal.aborted) return;
      clearInterval(timer);
      onStatus(limit ? 'Recording limit reached. Finishing transcription…' : 'Finishing transcription…');
      if (signal.aborted) return;
      if (!done) node!.port.postMessage('flush');
      const ok = await withDeadline(flushed, 1000);
      if (signal.aborted) return;
      if (!ok) return fail(new Error('Could not finish recording feedback'));
      // Release the microphone before waiting for the last transcription requests.
      await release();
      await draining;
      if (signal.aborted) return;
      controller.abort();
      onStatus('');
    });
  }

  onStatus('Opening microphone…');
  try {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') throw new Error('This browser cannot record feedback');
    const context = audio = new AudioContext();
    window.addEventListener('pagehide', cancel, { signal });
    const media = openVoiceMicrophone().then(opened => {
      if (signal.aborted) stopTracks(opened);
      else stream = opened;
      signal.throwIfAborted();
      return opened;
    });
    const [microphone, , processorReady, running] = await Promise.all([
      media, checkModel(signal), loadProcessor(context), withDeadline(context.resume().then(() => true), 2000),
    ]);
    signal.throwIfAborted();
    if (!processorReady || !running || context.state !== 'running') throw new Error('This browser could not start feedback audio');
    mime = `audio/f32le;rate=${context.sampleRate}`;
    source = context.createMediaStreamSource(microphone);
    node = new AudioWorkletNode(context, 'feedback-voice-capture', {
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { maxSamples: context.sampleRate * maxDuration / 1000 },
    });
    node.port.onmessage = ({ data }: MessageEvent<Float32Array<ArrayBuffer> | number | 'done' | 'gap' | 'limit' | 'split' | 'speech'>) => {
      if (data === 'done' || data === 'limit') {
        done = true;
        resolveFlush(true);
        if (data === 'limit') void finish(true);
      } else if (data === 'gap') {
        fail(new Error('Feedback audio was interrupted'));
      } else if (data === 'speech') {
        speaking = true;
        if (!stopping) onStatus('Recording…');
      } else if (data === 'split') {
        pendingSplits.shift();
      } else if (typeof data === 'number') {
        onLevel(data);
      } else if (queue.length >= 6) {
        fail(new Error('Feedback transcription could not keep up'));
      } else {
        // The worklet sends all clips for the old view before its split acknowledgment.
        speaking = false;
        queue.push({ clip: data, kind: pendingSplits[0] ?? getView() });
        draining ??= drain();
      }
    };
    const interrupted = () => {
      if (!done && !closing) fail(new Error('Feedback audio was interrupted'));
    };
    node.addEventListener('processorerror', interrupted, { signal });
    context.addEventListener('statechange', () => {
      if (context.state !== 'running') interrupted();
    }, { signal });
    for (const track of microphone.getAudioTracks()) track.addEventListener('ended', interrupted, { signal });
    // Pull the worklet from the output graph. It outputs silence.
    node.connect(context.destination);
    source.connect(node);
    const started = performance.now();
    const wallStarted = Date.now();
    timer = window.setInterval(() => {
      if (Math.max(performance.now() - started, Date.now() - wallStarted) >= maxDuration) void finish(true);
    }, 1000);
    onStatus('Listening…');
    return { stop: () => finish(), cancel, split };
  } catch (error) {
    fail(error);
    throw error;
  }
}
