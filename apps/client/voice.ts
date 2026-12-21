import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { TranscribeModel as VoiceModel } from 'transcribe-cpp';

const modelFile = 'parakeet-unified-en-0.6b-Q8_0.gguf';
const modelDir = join(homedir(), '.local/share/cloud-agents-client/models');
const modelPath = join(modelDir, modelFile);
const modelUrl = 'https://huggingface.co/handy-computer/parakeet-unified-en-0.6b-gguf/resolve/7e948f21b7bdbac698d3318db9d350f1096f3b6c/' + modelFile;
const modelSize = 731357568;
const modelHash = '4b50b6dd862bf6e346929aaf4f5eaacec003bfa3f56462d6c874b41ef2f38795';
const sampleRate = 16000;
const maxSeconds = 60 * 60;
let available: boolean | undefined;
let download: Promise<void> | undefined;
let loading: Promise<VoiceModel> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let busy = false;
const waiting = new Set<() => void>();

function hasVoiceTools() {
  try {
    import.meta.resolve('transcribe-cpp');
  } catch {
    return false;
  }
  return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 2000, killSignal: 'SIGKILL' }).status === 0;
}

export function voiceState(): 'ready' | 'missing' | 'downloading' | 'unavailable' {
  if (!(available ??= hasVoiceTools())) return 'unavailable';
  if (download) return 'downloading';
  const file = statSync(modelPath, { throwIfNoEntry: false });
  return file?.isFile() && file.size === modelSize ? 'ready' : 'missing';
}

async function fetchModel() {
  await mkdir(modelDir, { recursive: true, mode: 0o700 });
  const temporary = `${modelPath}.${randomUUID()}.part`;
  const signal = AbortSignal.timeout(30 * 60_000);
  try {
    const response = await fetch(modelUrl, { signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error('Cannot download the voice model');
    }
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) {
        size += chunk.length;
        if (size > modelSize) throw new Error('Voice model exceeds the expected size');
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
    if (size !== modelSize || hash.digest('hex') !== modelHash) throw new Error('Voice model failed verification');
    await rename(temporary, modelPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function downloadVoice(): Promise<void> {
  if (download) return download;
  const state = voiceState();
  if (state === 'ready') return Promise.resolve();
  if (state === 'unavailable') return Promise.reject(new Error('Voice is unavailable'));
  download = fetchModel().finally(() => { download = undefined; });
  return download;
}

function decode(audio: Buffer, signal: AbortSignal, rate?: number) {
  const seconds = rate ? 46 : maxSeconds;
  const pcm = new Float32Array(seconds * sampleRate);
  const bytes = new Uint8Array(pcm.buffer);
  const decodeSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  return new Promise<Float32Array>((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-nostdin', '-max_alloc', '67108864', '-filter_threads', '1',
      '-protocol_whitelist', 'pipe',
      ...(rate ? ['-f', 'f32le', '-ar', String(rate), '-ac', '1']
        : ['-format_whitelist', 'matroska,webm,ogg,mov,mp4,m4a,3gp,3g2,mj2']),
      '-max_streams', '8', '-threads', '1', '-i', 'pipe:0', '-map', '0:a:0',
      '-t', String(seconds), '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1',
    ], { signal: decodeSignal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'] });
    let size = 0;
    let failed = false;
    child.once('error', () => { failed = true; });
    child.stdout.on('data', (chunk: Buffer) => {
      if (size + chunk.length > bytes.length) {
        failed = true;
        child.kill('SIGKILL');
      } else {
        bytes.set(chunk, size);
        size += chunk.length;
      }
    });
    child.once('close', code => {
      if (decodeSignal.aborted) reject(decodeSignal.reason);
      else if (failed || code !== 0 || !size || size % 4) reject(new Error('Cannot decode audio'));
      else resolve(pcm.subarray(0, size / 4));
    });
    // FFmpeg can close the input pipe before reading all bytes at the duration limit.
    child.stdin.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') failed = true;
    });
    child.stdin.end(audio);
  });
}

function meanSquare(pcm: Float32Array, start: number, end: number) {
  let energy = 0;
  for (let i = start; i < end; i++) energy += pcm[i] * pcm[i];
  return energy / (end - start);
}

function* splitAtPauses(pcm: Float32Array) {
  const minChunk = 25 * sampleRate;
  const minTail = 10 * sampleRate;
  const frame = sampleRate / 50;
  const pause = 15 * frame;
  const maxChunk = 45 * sampleRate;
  // Prefer 300 ms of quiet. For continuous speech, use the quietest short gap
  // so Parakeet never needs full attention over a whole long recording.
  let start = 0;
  while (pcm.length - start > minChunk + minTail + pause) {
    const end = Math.min(start + maxChunk, pcm.length - minTail);
    const quietPower = Math.min(0.005 ** 2, meanSquare(pcm, start, end) / 64);
    let quiet = 0;
    let lowest = Infinity;
    let cut = start + minChunk;
    for (let offset = cut; offset + frame <= end; offset += frame) {
      const power = meanSquare(pcm, offset, offset + frame);
      if (power < lowest) {
        lowest = power;
        cut = offset + frame / 2;
      }
      quiet = power <= quietPower ? quiet + frame : 0;
      if (quiet >= pause) {
        cut = offset + frame - pause / 2;
        break;
      }
    }
    yield pcm.subarray(start, cut);
    start = cut;
  }
  yield pcm.subarray(start);
}

async function loadModel() {
  const { TranscribeModel } = await import('transcribe-cpp');
  return TranscribeModel.load(modelPath, { backend: 'cpu' });
}

function releaseLater(model: VoiceModel) {
  clearTimeout(idle);
  idle = setTimeout(() => {
    loading = undefined;
    model.dispose();
  }, 11 * 60_000).unref();
}

export async function prepareVoice() {
  if (loading) {
    idle?.refresh();
    return loading;
  }
  loading = loadModel();
  try {
    releaseLater(await loading);
    return loading;
  } catch (error) {
    loading = undefined;
    throw error;
  }
}

async function voiceTurn<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  if (busy) {
    await new Promise<void>((resolve, reject) => {
      const next = () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        waiting.delete(next);
        reject(signal.reason);
      };
      waiting.add(next);
      signal.addEventListener('abort', cancel, { once: true });
    });
  } else {
    busy = true;
  }
  try {
    signal.throwIfAborted();
    return await run();
  } finally {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    } else {
      busy = false;
    }
  }
}

async function transcribeChunk(chunk: Float32Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const model = await prepareVoice();
  clearTimeout(idle);
  idle = undefined;
  try {
    signal.throwIfAborted();
    const result = await model.transcribe(chunk, { language: 'en', timestamps: 'none', signal }).catch(() => {
      // Native errors can include a partial transcript.
      signal.throwIfAborted();
      throw new Error('Voice transcription failed');
    });
    signal.throwIfAborted();
    if (result.aborted || result.truncated) throw new Error('Voice transcription did not finish');
    return result.text.trim();
  } finally {
    releaseLater(model);
  }
}

export async function transcribe(audio: Buffer, signal: AbortSignal, rate?: number): Promise<string> {
  signal.throwIfAborted();
  if (voiceState() !== 'ready') throw new Error('Voice is not ready');
  if (!audio.length) throw new Error('Audio is empty');
  if (rate && (audio.length % 4 || audio.length > 46 * rate * 4)) throw new Error('Invalid voice clip');
  if (rate) return voiceTurn(signal, async () => transcribeChunk(await decode(audio, signal, rate), signal));

  const pcm = await voiceTurn(signal, () => decode(audio, signal));
  const parts: string[] = [];
  // Give already queued requests a turn between chunks of a long recording.
  for (const chunk of splitAtPauses(pcm)) {
    const text = await voiceTurn(signal, () => transcribeChunk(chunk, signal));
    if (text) parts.push(text);
  }
  return parts.join(' ');
}
