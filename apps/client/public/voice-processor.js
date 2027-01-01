const framesPerSecond = 50;
const eagerStartFrames = 8 * framesPerSecond;
const eagerLimitFrames = 20 * framesPerSecond;
const pauseFrames = 30;
const cutWindowFrames = 5 * framesPerSecond;

class VoiceCapture extends AudioWorkletProcessor {
  #frame = Math.round(sampleRate / framesPerSecond);
  #samples = new Float32Array(this.#frame * eagerLimitFrames);
  #used = 0;
  #power = 0;
  #quiet = 0;
  #lowest = Infinity;
  #cut = 0;
  #started = false;
  #stopped = false;
  #remaining;

  constructor({ processorOptions }) {
    super();
    this.#remaining = processorOptions.maxSamples;
    this.port.onmessage = () => this.#finish('done');
  }

  #finish(reason) {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#emit(this.#used);
    this.port.postMessage(reason);
  }

  #emit(cut) {
    if (!cut) return;
    // Transfer the clip without copying it on the audio thread. Retain only the samples after the cut.
    const clip = this.#samples.subarray(0, cut);
    if (!this.#stopped) {
      const next = new Float32Array(this.#samples.length);
      next.set(this.#samples.subarray(cut, this.#used));
      this.#samples = next;
    }
    this.#used -= cut;
    this.#quiet = 0;
    this.#lowest = Infinity;
    this.#cut = 0;
    this.port.postMessage(clip, [clip.buffer]);
  }

  process(inputs) {
    if (this.#stopped) return false;
    const input = inputs[0][0];
    if (!input) {
      if (!this.#started) return true;
      this.#stopped = true;
      this.port.postMessage('gap');
      return false;
    }
    this.#started = true;
    const frame = this.#frame;
    const count = Math.min(input.length, this.#remaining);
    this.#remaining -= count;
    for (let i = 0; i < count; i++) {
      const sample = input[i];
      this.#samples[this.#used++] = sample;
      this.#power += sample * sample;
      if (this.#used % frame) continue;
      const power = this.#power / frame;
      this.#power = 0;
      if (this.#used <= frame * eagerStartFrames) continue;
      this.#quiet = power <= 0.005 ** 2 ? this.#quiet + 1 : 0;
      if (this.#quiet === pauseFrames) {
        this.#emit(this.#used - frame * (pauseFrames / 2));
        continue;
      }
      // If there is no pause, cut at the quietest 20 ms frame in the last five seconds.
      if (this.#used > this.#samples.length - frame * cutWindowFrames && power < this.#lowest) {
        this.#lowest = power;
        this.#cut = this.#used;
      }
      if (this.#used === this.#samples.length) this.#emit(this.#cut || this.#used);
    }
    if (!this.#remaining) this.#finish('limit');
    return !this.#stopped;
  }
}

registerProcessor('voice-capture', VoiceCapture);

const minSpeechPower = 0.008 ** 2;

class FeedbackVoiceCapture extends AudioWorkletProcessor {
  #frame = Math.round(sampleRate / 50);
  #preRoll = this.#frame * 15;
  #samples = new Float32Array(this.#frame * 2250);
  #used = 0;
  #power = 0;
  #noisePower = 0;
  #onset = 0;
  #quiet = 0;
  #speechEnd = 0;
  #speaking = false;
  #started = false;
  #stopped = false;
  #remaining;

  constructor({ processorOptions }) {
    super();
    this.#remaining = processorOptions.maxSamples;
    this.port.onmessage = ({ data }) => {
      if (this.#stopped) return;
      if (data === 'split') {
        this.#flush();
        this.port.postMessage('split');
      } else if (data === 'flush') {
        this.#finish('done');
      }
    };
  }

  #emit() {
    if (this.#speechEnd) {
      const clip = this.#samples.slice(0, Math.min(this.#used, this.#speechEnd + this.#frame * 10));
      this.port.postMessage(clip, [clip.buffer]);
    }
    this.#used = 0;
    this.#speechEnd = 0;
  }

  get #holdPower() {
    return Math.max(minSpeechPower, this.#noisePower * 2.25);
  }

  #flush() {
    if (this.#speaking) {
      const partial = this.#used % this.#frame;
      if (partial && this.#power > partial * this.#holdPower) this.#speechEnd = this.#used;
    }
    this.#emit();
    this.#power = 0;
    this.#onset = 0;
    this.#quiet = 0;
    this.#speaking = false;
  }

  #finish(reason) {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#flush();
    this.port.postMessage(reason);
  }

  #readFrame() {
    const power = this.#power / this.#frame;
    this.#power = 0;
    this.port.postMessage(Math.min(1, 4 * Math.sqrt(power)));
    if (!this.#speaking) {
      const voiced = power > Math.max(minSpeechPower, this.#noisePower * 4);
      if (!voiced) this.#noisePower += (power - this.#noisePower) * 0.05;
      // Require 80 ms above the noise floor. Keep the sound before it.
      this.#onset = voiced ? this.#onset + 1 : 0;
      if (this.#onset === 4) {
        this.#speaking = true;
        this.#speechEnd = this.#used;
        this.#quiet = 0;
      } else if (this.#used > this.#preRoll) {
        this.#samples.copyWithin(0, this.#used - this.#preRoll, this.#used);
        this.#used = this.#preRoll;
      }
      return;
    }
    if (power > this.#holdPower) {
      this.#speechEnd = this.#used;
      this.#quiet = 0;
    } else if (++this.#quiet === 60) {
      // After 1200 ms of quiet, send the phrase. Keep only 200 ms of trailing quiet in it.
      const end = this.#used;
      this.#emit();
      this.#used = Math.min(end, this.#preRoll);
      this.#samples.copyWithin(0, end - this.#used, end);
      this.#speaking = false;
      this.#onset = 0;
    }
    // Keep continuous speech within the PCM endpoint's clip limit.
    if (this.#used === this.#samples.length) this.#emit();
  }

  process(inputs) {
    if (this.#stopped) return false;
    const input = inputs[0][0];
    if (!input) {
      if (!this.#started) return true;
      this.#stopped = true;
      this.port.postMessage('gap');
      return false;
    }
    this.#started = true;
    const count = Math.min(input.length, this.#remaining);
    this.#remaining -= count;
    for (let i = 0; i < count; i++) {
      const sample = input[i];
      this.#samples[this.#used++] = sample;
      this.#power += sample * sample;
      if (this.#used % this.#frame === 0) this.#readFrame();
    }
    if (!this.#remaining) this.#finish('limit');
    return !this.#stopped;
  }
}

registerProcessor('feedback-voice-capture', FeedbackVoiceCapture);
