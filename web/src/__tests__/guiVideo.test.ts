import { afterEach, describe, expect, it, vi } from 'vitest';
import { DECODE_TIMEOUT, HOLD_MS, MAX_FAILURES, VideoStream } from '../plugins/gui/video';

// A decoder that outputs each chunk at once, fails on chunks starting with
// 0xff and holds chunks starting with 0xee until the next one.
class FakeDecoder {
  static made: FakeDecoder[] = [];
  config?: VideoDecoderConfig;
  closed = false;
  constructor(private init: VideoDecoderInit) {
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
      for (const t of out) this.init.output({ timestamp: t, close() {} } as unknown as VideoFrame);
    });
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

describe('video codecs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('asks for video only with WebCodecs in a secure context', async () => {
    const asked: string[] = [];
    vi.stubGlobal('VideoDecoder', {
      isConfigSupported: async (c: { codec: string }) => (asked.push(c.codec), { supported: c.codec === 'vp8' }),
    });
    vi.stubGlobal('isSecureContext', false);
    expect(await (await import('../plugins/gui/video')).videoCodecs()).toEqual([]);
    vi.resetModules();
    vi.stubGlobal('isSecureContext', true);
    expect(await (await import('../plugins/gui/video')).videoCodecs()).toEqual(['vp8']);
    // H.264 of the machine is High profile: probed at a level a 1080p
    // decoder takes.
    expect(asked).toEqual(['avc1.640028', 'vp8']);
  });
});

describe('video streams', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeDecoder.made = [];
  });

  const stream = (onError = () => {}, more: { late?: (f: VideoFrame) => void; broken?: () => void } = {}) => {
    vi.stubGlobal('VideoDecoder', FakeDecoder);
    vi.stubGlobal('EncodedVideoChunk', FakeChunk);
    return new VideoStream({ window: 7, codec: 'avc1.64001f', encoder: 'h264_nvenc', w: 640, h: 480 }, { error: onError, ...more });
  };
  const data = (b = 1) => new Uint8Array([b]);

  it('decodes from a key frame on, for low latency', async () => {
    const s = stream();
    expect(FakeDecoder.made[0].config).toMatchObject({ codec: 'avc1.64001f', codedWidth: 640, optimizeForLatency: true });
    expect(await s.decode(data(), false, 1)).toBeUndefined();
    expect((await s.decode(data(), true, 2))?.timestamp).toBe(2);
    expect((await s.decode(data(), false, 3))?.timestamp).toBe(3);
  });

  it('starts over at the next key frame after an error', async () => {
    const onError = vi.fn();
    const s = stream(onError);
    await s.decode(data(), true, 1);
    expect(await s.decode(data(0xff), false, 2)).toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(FakeDecoder.made[0].closed).toBe(true);
    expect(s.needKey).toBe(true);
    expect(await s.decode(data(), false, 3)).toBeUndefined();
    expect((await s.decode(data(), true, 4))?.timestamp).toBe(4);
    expect(FakeDecoder.made).toHaveLength(2);
  });

  // A decoder that holds a frame until the next one comes: the frame is
  // given up as held (acknowledged), so that the next one is sent, and
  // drawn once it comes out.
  it('lets a held frame go and draws it when it comes out', async () => {
    vi.useFakeTimers();
    try {
      const late: number[] = [];
      const s = stream(undefined, { late: (f) => late.push(f.timestamp) });
      const first = s.decode(data(0xee), true, 1);
      await vi.advanceTimersByTimeAsync(HOLD_MS);
      expect(await first).toBeUndefined();
      expect((await s.decode(data(), false, 2))?.timestamp).toBe(2);
      expect(late).toEqual([1]);
      expect(FakeDecoder.made).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // Nothing out for a second while frames wait: started over; failing
  // again and again without a frame out: it cannot decode the stream.
  it('starts over when stuck, and gives up after failing in a row', async () => {
    vi.useFakeTimers();
    try {
      const onError = vi.fn();
      const broken = vi.fn();
      const s = stream(onError, { broken });
      void s.decode(data(0xee), true, 1);
      await vi.advanceTimersByTimeAsync(DECODE_TIMEOUT + HOLD_MS);
      expect(onError).toHaveBeenCalledTimes(1);
      for (let i = 1; i < MAX_FAILURES; i++) await s.decode(data(0xff), true, 10 + i);
      expect(broken).toHaveBeenCalledTimes(1);
      expect(s.broken).toBe(true);
      expect(await s.decode(data(), true, 20)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
