class VoiceCapture extends AudioWorkletProcessor {
  #frame = Math.round(sampleRate / 50);
  #samples = new Float32Array(this.#frame * 2250);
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
      if (this.#used <= frame * 1250) continue;
      this.#quiet = power <= 0.005 ** 2 ? this.#quiet + 1 : 0;
      if (this.#quiet === 15) {
        this.#emit(this.#used - frame * 7);
        continue;
      }
      // If there is no pause, cut at the quietest 20 ms frame in the last five seconds.
      if (this.#used > frame * 2000 && power < this.#lowest) {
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
