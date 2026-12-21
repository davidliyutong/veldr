import { vi } from 'vitest';

// A decoder that outputs each chunk at once, fails on chunks starting with
// 0xff and holds chunks starting with 0xee until the next one.
export class FakeDecoder {
  static supported = true;
  static async isConfigSupported() {
    return { supported: this.supported };
  }
  static made: FakeDecoder[] = [];
  config?: VideoDecoderConfig;
  closed = false;
  constructor(readonly init: VideoDecoderInit) {
    FakeDecoder.made.push(this);
  }
  configure(c: VideoDecoderConfig) {
    this.config = c;
  }
  held: number[] = [];
  decode(chunk: { type: string; timestamp: number; data: Uint8Array }) {
    if (chunk.data[0] === 0xff) {
      this.init.error(new DOMException('bad stream'));
      return;
    }
    if (chunk.data[0] === 0xee) {
      this.held.push(chunk.timestamp);
      return;
    }
    const out = [...this.held.splice(0), chunk.timestamp];
    queueMicrotask(() => {
      for (const t of out) this.frame(t);
    });
  }
  frame(timestamp: number) {
    const close = vi.fn();
    this.init.output({ timestamp, close } as unknown as VideoFrame);
    return close;
  }
  close() {
    this.closed = true;
  }
}

class FakeChunk {
  constructor(o: object) {
    Object.assign(this, o);
  }
}

export function installVideo() {
  FakeDecoder.made = [];
  FakeDecoder.supported = true;
  vi.stubGlobal('VideoDecoder', FakeDecoder);
  vi.stubGlobal('EncodedVideoChunk', FakeChunk);
}
