// A stand-in for the hub's upload endpoint in tests. Uploads are fetches
// with a streamed body (lib/files.ts sendBody): each is recorded, and
// either answered at once by a reply function or driven by the test, which
// pulls the body as the desktop app's shell would (progress, sent) and
// answers (respond, fail). Install it with vi.stubGlobal('fetch',
// FakeUpload.fetch), or call FakeUpload.fetch from a test's own fetch for a
// streamed body.
//
// jsdom's Blob has no stream(): importing this module gives it one that
// hands out as many bytes as the test pulls, so the progress reported is
// exact.

/** Bytes the next pull of a body gives. */
let want = Infinity;

if (typeof Blob.prototype.stream !== 'function') {
  Blob.prototype.stream = function stream(this: Blob) {
    let bytes: Uint8Array | undefined;
    let at = 0;
    return new ReadableStream<Uint8Array>(
      {
        pull: async (c) => {
          bytes ??= new Uint8Array(await this.arrayBuffer());
          if (at >= bytes.length) {
            c.close();
            return;
          }
          const n = Math.max(1, Math.min(want, bytes.length - at));
          c.enqueue(bytes.subarray(at, at + n));
          at += n;
        },
      },
      { highWaterMark: 0 },
    ) as ReturnType<Blob['stream']>;
  };
}

export class FakeUpload {
  static requests: FakeUpload[] = [];
  /** Answers each request on the next tick when set: [status, JSON body]. */
  static reply: ((url: string) => [number, unknown]) | undefined;

  readonly url: string;
  readonly method: string;
  /** Whether the page cancelled it (its signal). */
  aborted = false;
  /** Bytes of the body pulled so far. */
  pulled = 0;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private resolve!: (r: Response) => void;
  private reject!: (e: unknown) => void;
  readonly answer: Promise<Response>;

  static reset() {
    FakeUpload.requests = [];
    FakeUpload.reply = undefined;
  }

  /** fetch for an upload: records it and answers when the test says. */
  static fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const req = new FakeUpload(String(input), init);
    FakeUpload.requests.push(req);
    return req.answer;
  };

  private constructor(url: string, init: RequestInit) {
    this.url = url;
    this.method = init.method ?? 'GET';
    this.reader = (init.body as ReadableStream<Uint8Array>).getReader();
    this.answer = new Promise<Response>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    init.signal?.addEventListener('abort', () => {
      this.aborted = true;
      this.reject(new DOMException('aborted', 'AbortError'));
    });
    const reply = FakeUpload.reply;
    if (reply)
      setTimeout(async () => {
        const [status, json] = reply(this.url);
        await this.sent();
        this.respond(status, json);
      });
  }

  /** Pulls the body up to loaded bytes. */
  async progress(loaded: number) {
    want = loaded - this.pulled;
    try {
      const { value } = await this.reader.read();
      this.pulled += value?.byteLength ?? 0;
    } finally {
      want = Infinity;
    }
  }

  /** Pulls the rest of the body: all of it was sent. */
  async sent() {
    for (;;) {
      const { done, value } = await this.reader.read();
      if (done) return;
      this.pulled += value.byteLength;
    }
  }

  respond(status: number, json: unknown) {
    this.resolve(Response.json(json, { status }));
  }

  /** The connection is lost. */
  fail() {
    this.reject(new TypeError('Failed to fetch'));
  }
}
