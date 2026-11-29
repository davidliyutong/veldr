// Same-origin AudioWorkletProcessor that downsamples microphone audio to
// 16 kHz mono Int16LE PCM in fixed 40 ms chunks (640 samples = 1280 bytes)
// and streams transferable ArrayBuffers + RMS level to the main thread.
const TARGET_RATE = 16000;
const CHUNK_SAMPLES = 640; // 40 ms @ 16 kHz

class AiPcmWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._outPos = 0;
    this._phase = 0;
    this._prevSample = 0;
    this._sumSq = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) return true;

    const ratio = sampleRate / TARGET_RATE;
    const len = ch0.length;

    while (this._phase < len) {
      const idx = Math.floor(this._phase);
      const frac = this._phase - idx;
      const s0 = idx === 0 ? this._prevSample : ch0[idx - 1];
      const s1 = ch0[idx];
      const sample = s0 + (s1 - s0) * frac;
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this._sumSq += clamped * clamped;
      this._out[this._outPos++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);

      if (this._outPos >= CHUNK_SAMPLES) {
        const rms = Math.sqrt(this._sumSq / CHUNK_SAMPLES);
        const buf = this._out.buffer;
        this.port.postMessage({ pcm: buf, rms }, [buf]);
        this._out = new Int16Array(CHUNK_SAMPLES);
        this._outPos = 0;
        this._sumSq = 0;
      }
      this._phase += ratio;
    }

    this._prevSample = ch0[len - 1];
    this._phase -= len;
    return true;
  }
}

registerProcessor('ai-pcm-worklet', AiPcmWorkletProcessor);
