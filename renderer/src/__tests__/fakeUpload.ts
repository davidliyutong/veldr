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
  /** Optional simulated server-side lease offsets keyed by uploadId (for resume tests). */
  static leases = new Map<string, { offset: number; totalBytes: number; leaseExpiresAt: number }>();
  /** Optional error responder for GET .../uploads/:uploadId (for transient lease query failure tests). */
  static leaseQueryReply: ((uploadId: string) => Response | Promise<Response> | Error | undefined) | undefined;
  /** Upload IDs explicitly aborted via DELETE .../uploads/:uploadId. */
  static abortedLeases: string[] = [];

  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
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
    FakeUpload.leases.clear();
    FakeUpload.leaseQueryReply = undefined;
    FakeUpload.abortedLeases = [];
  }

  /** fetch for an upload: records POST uploads and handles GET/DELETE lease calls. */
  static fetch = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const leaseMatch = /\/uploads\/([^/?#]+)$/.exec(url);
    if (leaseMatch && (method === 'GET' || method === 'DELETE')) {
      const uploadId = decodeURIComponent(leaseMatch[1]);
      if (method === 'DELETE') {
        FakeUpload.leases.delete(uploadId);
        FakeUpload.abortedLeases.push(uploadId);
        return Promise.resolve(Response.json({ removed: true }, { status: 200 }));
      }
      const custom = FakeUpload.leaseQueryReply?.(uploadId);
      if (custom instanceof Error) return Promise.reject(custom);
      if (custom) return Promise.resolve(custom);
      const lease = FakeUpload.leases.get(uploadId);
      if (!lease) return Promise.resolve(Response.json({ error: 'not_found' }, { status: 404 }));
      return Promise.resolve(Response.json({ uploadId, ...lease }, { status: 200 }));
    }
    const req = new FakeUpload(url, init);
    FakeUpload.requests.push(req);
    return req.answer;
  };

  private constructor(url: string, init: RequestInit) {
    this.url = url;
    this.method = init.method ?? 'GET';
    this.headers = new Headers(init.headers);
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
