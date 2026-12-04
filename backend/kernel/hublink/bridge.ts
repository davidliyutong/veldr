// Hublink L1 stream bridge for HTTP requests and WebSocket channels
// (PLAN.md §6.1, §6.2), carrying the same frame wire format as the desktop
// stdio bridge (`hosts/desktop/bridge.ts` + `hosts/desktop/mux.ts`):
//
//   - OPEN payload (UTF-8 JSON):
//       `{ t: 'request', head: RequestHead }`  (stream kind: request | upload | download)
//       `{ t: 'channel', head: ChannelHead }`  (stream kind: channel)
//   - DATA frames use `aux` to tag the subkind:
//       aux = 0 (JSON):  control object (ResponseHead, credit, end, error, abort, open, close, ack, oversize)
//       aux = 1 (TEXT):  UTF-8 text WebSocket message
//       aux = 2 (BYTES): raw Uint8Array WebSocket message
//       aux = 3 (CHUNK): raw Uint8Array HTTP body chunk (`{ t: 'chunk', data }`)
import { CancelCode, MAX_FRAME_PAYLOAD, type StreamKind } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { HublinkSession } from '#shared/proto/hublink/session.ts';
import type { Channel, ChannelHandlers, ChannelOpen } from '../channel.ts';

export const WINDOW = 8;
export const ACK_BYTES = 64 << 10;
export const ABNORMAL = 1006;
export const INTERNAL = 1011;
export const TOO_BIG = 1009;
export const MAX_MESSAGE = 64 << 20;
/** Maximum bytes per HTTP body `AUX_CHUNK` frame (<= 64 KiB, fitting in one L1 DATA frame). */
export const MAX_BODY_CHUNK = MAX_FRAME_PAYLOAD;
const CLOSE_WAIT_MS = 5000;

export const AUX_JSON = 0;
export const AUX_TEXT = 1;
export const AUX_BYTES = 2;
export const AUX_CHUNK = 3;

export interface RequestHead {
  method: string;
  url: string;
  headers: [string, string][];
  body: boolean;
}

export interface ResponseHead {
  status: number;
  statusText: string;
  headers: [string, string][];
}

export interface ChannelHead {
  url: string;
  headers: [string, string][];
}

export type BridgeFrame =
  | { t: 'head'; head: ResponseHead }
  | { t: 'chunk'; data: Uint8Array }
  | { t: 'end' }
  | { t: 'error'; message: string }
  | { t: 'credit'; n: number }
  | { t: 'abort' };

export type ChannelControl =
  { t: 'open'; protocol: string } | { t: 'close'; code: number; reason: string } | { t: 'ack'; n: number } | { t: 'oversize' };

export interface StreamPort {
  post(msg: unknown): void;
  listen(message: (data: unknown) => void, closed: () => void): void;
  close(): void;
}

export type Upgrade = (open: ChannelOpen, opts?: { compress?: boolean }) => Response;

const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const utf8Encoder = new TextEncoder();
const OVERSIZE_JSON = Buffer.from(JSON.stringify({ t: 'oversize' } satisfies ChannelControl), 'utf8');

function later(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return t;
}

function asBytes(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(0);
}

function compact(b: Uint8Array): Uint8Array {
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : b.slice();
}

function exceedsLimit(d: string | Uint8Array, limit: number): boolean {
  if (typeof d !== 'string') return d.byteLength > limit;
  if (d.length > limit) return true;
  if (d.length * 3 <= limit) return false;
  return utf8Encoder.encode(d).byteLength > limit;
}

const isBridgeFrame = (m: unknown): m is BridgeFrame => typeof m === 'object' && m !== null && typeof (m as { t?: unknown }).t === 'string';

const isChannelControl = (m: unknown): m is ChannelControl =>
  typeof m === 'object' && m !== null && !ArrayBuffer.isView(m) && !(m instanceof ArrayBuffer);

const channelSize = (d: string | Uint8Array | ArrayBuffer): number => (typeof d === 'string' ? d.length : d.byteLength);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Adapts a hublink MuxStream to the bridge's Port interface. */
export class HublinkStreamPort implements StreamPort {
  private readonly role: 'client' | 'server';
  private readonly stream: MuxStream;
  private readonly maxMessage: number;
  private onMessage?: (data: unknown) => void;
  private onClose?: () => void;
  private readonly pending: unknown[] = [];
  private localClosed = false;
  private remoteClosed = false;
  private closeDelivered = false;
  private _closeReason = '';

  constructor(role: 'client' | 'server', stream: MuxStream, maxMessage: number = MAX_MESSAGE) {
    this.role = role;
    this.stream = stream;
    this.maxMessage = maxMessage;
    stream.onMessage((payload, aux) => this.deliver(aux, payload));
    stream.onEnd(() => this.remoteClose());
    stream.onCancel((_code, reason) => {
      if (reason) this._closeReason = reason;
      this.remoteClose();
    });
  }

  get closeReason(): string {
    return this._closeReason;
  }

  post(msg: unknown): void {
    if (this.localClosed || this.remoteClosed) return;
    if (typeof msg === 'string') {
      if (msg.length > this.maxMessage) {
        this.rejectOversize();
        return;
      }
      const buf = Buffer.from(msg, 'utf8');
      if (buf.byteLength > this.maxMessage) {
        this.rejectOversize();
        return;
      }
      this.stream.trySend(buf, { aux: AUX_TEXT });
      return;
    }
    if (msg instanceof Uint8Array || msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
      const b = asBytes(msg);
      if (b.byteLength > this.maxMessage) {
        this.rejectOversize();
        return;
      }
      this.stream.trySend(b, { aux: AUX_BYTES });
      return;
    }
    if (typeof msg === 'object' && msg !== null && (msg as { t?: unknown }).t === 'chunk') {
      const b = asBytes((msg as BridgeFrame & { t: 'chunk' }).data);
      if (b.byteLength > this.maxMessage) {
        this.close();
        return;
      }
      this.stream.trySend(b, { aux: AUX_CHUNK });
      return;
    }
    const json = Buffer.from(JSON.stringify(msg), 'utf8');
    if (json.byteLength > this.maxMessage) {
      this.close();
      return;
    }
    this.stream.trySend(json, { aux: AUX_JSON });
  }

  private rejectOversize(): void {
    if (this.role === 'client') {
      this.stream.trySend(OVERSIZE_JSON, { aux: AUX_JSON });
      return;
    }
    const closeCtrl = Buffer.from(
      JSON.stringify({ t: 'close', code: TOO_BIG, reason: 'message too big' } satisfies ChannelControl),
      'utf8',
    );
    this.stream.trySend(closeCtrl, { aux: AUX_JSON });
    this.close();
  }

  listen(message: (data: unknown) => void, closed: () => void): void {
    this.onMessage = message;
    this.onClose = closed;
    while (this.pending.length > 0 && !this.localClosed) {
      message(this.pending.shift());
    }
    if ((this.remoteClosed || this.localClosed) && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(closed);
    }
  }

  private deliver(kind: number, payload: Uint8Array): void {
    if (this.localClosed || this.remoteClosed) return;
    let msg: unknown;
    switch (kind) {
      case AUX_TEXT:
        msg = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
        break;
      case AUX_BYTES:
        msg = payload.slice();
        break;
      case AUX_CHUNK:
        msg = { t: 'chunk', data: payload.slice() } satisfies BridgeFrame;
        break;
      case AUX_JSON:
        try {
          msg = JSON.parse(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8'));
        } catch {
          return;
        }
        break;
      default:
        return;
    }
    if (this.onMessage) this.onMessage(msg);
    else this.pending.push(msg);
  }

  private remoteClose(): void {
    if (this.remoteClosed) return;
    this.remoteClosed = true;
    if (!this.localClosed) {
      this.localClosed = true;
      this.pending.length = 0;
      this.stream.end();
    }
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      this.onClose();
    }
  }

  close(): void {
    if (this.localClosed) return;
    this.localClosed = true;
    this.pending.length = 0;
    this.stream.end();
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(this.onClose);
    }
  }

  cancel(reason = ''): void {
    if (this.localClosed) return;
    this.localClosed = true;
    this.pending.length = 0;
    this.stream.cancel(CancelCode.CANCELLED, reason);
    if (this.onClose && !this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(this.onClose);
    }
  }
}

class Credit {
  private n: number;
  private ended = false;
  private waiter?: () => void;

  constructor(n: number) {
    this.n = n;
  }

  give(n: number): void {
    if (!Number.isInteger(n) || n <= 0) return;
    this.n += n;
    this.wake();
  }

  end(): void {
    this.ended = true;
    this.wake();
  }

  async take(): Promise<boolean> {
    while (this.n <= 0 && !this.ended) await new Promise<void>((r) => (this.waiter = r));
    if (this.ended) return false;
    this.n--;
    return true;
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }
}

class Inbound {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private received = 0;
  private credited = 0;
  private done = false;

  constructor(credit: (n: number) => void, cancel: () => void) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.controller = c;
        },
        pull: () => {
          if (this.received > this.credited && !this.done) {
            credit(this.received - this.credited);
            this.credited = this.received;
          }
        },
        cancel: () => {
          this.done = true;
          cancel();
        },
      },
      { highWaterMark: WINDOW / 2 },
    );
  }

  push(data: unknown): void {
    if (this.done) return;
    this.received++;
    this.controller.enqueue(asBytes(data));
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.controller.close();
  }

  fail(e: Error): void {
    if (this.done) return;
    this.done = true;
    this.controller.error(e);
  }
}

async function pump(body: ReadableStream<Uint8Array>, credit: Credit, send: (chunk: Uint8Array) => void): Promise<boolean> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value.byteLength === 0) continue;
      for (let off = 0; off < value.byteLength; off += MAX_BODY_CHUNK) {
        if (!(await credit.take())) {
          void reader.cancel().catch(() => {});
          return false;
        }
        const end = Math.min(off + MAX_BODY_CHUNK, value.byteLength);
        const slice = off === 0 && end === value.byteLength ? value : value.subarray(off, end);
        send(compact(slice));
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Pull-based stream over a fixed byte buffer yielding <= MAX_BODY_CHUNK slices on demand. */
function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let off = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (off >= bytes.byteLength) {
        c.close();
        return;
      }
      const end = Math.min(off + MAX_BODY_CHUNK, bytes.byteLength);
      c.enqueue(bytes.subarray(off, end));
      off = end;
      if (off >= bytes.byteLength) c.close();
    },
  });
}

/** Validates a parsed RequestHead from a remote hublink OPEN envelope. */
export function parseRequestHead(raw: unknown): RequestHead | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.method !== 'string' || !o.method || o.method.length > 16) return null;
  if (typeof o.url !== 'string' || !o.url || o.url.length > 16 * 1024) return null;
  if (!Array.isArray(o.headers) || o.headers.length > 256) return null;
  const headers: [string, string][] = [];
  for (const h of o.headers) {
    if (!Array.isArray(h) || h.length !== 2 || typeof h[0] !== 'string' || typeof h[1] !== 'string') return null;
    headers.push([h[0], h[1]]);
  }
  return { method: o.method, url: o.url, headers, body: Boolean(o.body) };
}

/** Validates a parsed ChannelHead from a remote hublink OPEN envelope. */
export function parseChannelHead(raw: unknown): ChannelHead | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.url !== 'string' || !o.url || o.url.length > 16 * 1024) return null;
  if (!Array.isArray(o.headers) || o.headers.length > 256) return null;
  const headers: [string, string][] = [];
  for (const h of o.headers) {
    if (!Array.isArray(h) || h.length !== 2 || typeof h[0] !== 'string' || typeof h[1] !== 'string') return null;
    headers.push([h[0], h[1]]);
  }
  return { url: o.url, headers };
}

/** Server side of an HTTP request stream over hublink. */
export async function serveHublinkRequest(
  port: StreamPort,
  head: RequestHead,
  handle: (req: Request) => Promise<Response>,
  sessionSignal?: AbortSignal,
): Promise<void> {
  const aborted = new AbortController();
  const credit = new Credit(WINDOW);
  let closed = false;
  const body = head.body
    ? new Inbound(
        (n) => port.post({ t: 'credit', n } satisfies BridgeFrame),
        () => {},
      )
    : undefined;
  const gone = () => {
    aborted.abort();
    body?.fail(new Error('aborted'));
    credit.end();
  };
  const onSessionAbort = () => {
    closed = true;
    gone();
    port.close();
  };
  if (sessionSignal?.aborted) {
    onSessionAbort();
    return;
  }
  sessionSignal?.addEventListener('abort', onSessionAbort, { once: true });

  port.listen(
    (m) => {
      if (!isBridgeFrame(m)) return;
      switch (m.t) {
        case 'chunk':
          body?.push(m.data);
          return;
        case 'end':
          body?.end();
          return;
        case 'abort':
          gone();
          return;
        case 'credit':
          credit.give(m.n);
          return;
      }
    },
    () => {
      closed = true;
      gone();
    },
  );

  let res: Response;
  try {
    const req = new Request(head.url, {
      method: head.method,
      headers: head.headers,
      body: body?.stream,
      signal: aborted.signal,
      ...({ duplex: 'half' } as object),
    });
    res = await handle(req);
  } catch (e) {
    res = Response.json({ error: 'internal', message: errMsg(e) }, { status: 500 });
  }
  try {
    if (closed || aborted.signal.aborted) {
      void res.body?.cancel().catch(() => {});
      return;
    }
    const headers: [string, string][] = [];
    res.headers.forEach((v, k) => {
      if (k !== 'set-cookie') headers.push([k, v]);
    });
    for (const c of res.headers.getSetCookie()) headers.push(['set-cookie', c]);
    port.post({ t: 'head', head: { status: res.status, statusText: res.statusText, headers } } satisfies BridgeFrame);
    if (head.method === 'HEAD' || NULL_BODY.has(res.status)) {
      void res.body?.cancel().catch(() => {});
      return;
    }
    if (!res.body) {
      port.post({ t: 'end' } satisfies BridgeFrame);
      return;
    }
    try {
      if (await pump(res.body, credit, (data) => port.post({ t: 'chunk', data } satisfies BridgeFrame))) {
        port.post({ t: 'end' } satisfies BridgeFrame);
      }
    } catch (e) {
      if (!closed) port.post({ t: 'error', message: errMsg(e) } satisfies BridgeFrame);
    }
  } finally {
    sessionSignal?.removeEventListener('abort', onSessionAbort);
    port.close();
  }
}

/** Server side of a WebSocket channel stream over hublink. */
export async function serveHublinkChannel(
  port: StreamPort,
  head: ChannelHead,
  handle: (req: Request, upgrade: Upgrade) => Promise<Response>,
  opts: { maxMessage?: number; sessionSignal?: AbortSignal; onDone?: () => void } = {},
): Promise<void> {
  const maxMessage = opts.maxMessage ?? MAX_MESSAGE;
  let open: ChannelOpen | undefined;
  const early: unknown[] = [];
  let earlyBytes = 0;
  let receive: (m: unknown) => void = (m) => {
    if (typeof m === 'string') {
      earlyBytes += exceedsLimit(m, maxMessage) ? maxMessage + 1 : m.length;
    } else if (m instanceof ArrayBuffer || ArrayBuffer.isView(m)) {
      earlyBytes += m.byteLength;
    } else if (isChannelControl(m) && m.t === 'oversize') {
      earlyBytes = maxMessage + 1;
      return;
    }
    if (earlyBytes <= maxMessage) early.push(m);
  };
  let gone: () => void = () => {};
  let closedEarly = false;
  let finished = false;
  const markDone = () => {
    if (finished) return;
    finished = true;
    opts.onDone?.();
  };

  port.listen(
    (m) => receive(m),
    () => {
      closedEarly = true;
      gone();
    },
  );

  const upgrade: Upgrade = (o) => {
    open = o;
    return new Response(null, { status: 200 });
  };
  let res: Response | undefined;
  try {
    res = await handle(new Request(head.url, { headers: head.headers }), upgrade);
  } catch {
    res = undefined;
  }
  if (!open) {
    let reason = `refused ${res?.status ?? 500}`;
    try {
      const j = (await res?.json()) as { error?: unknown } | undefined;
      if (typeof j?.error === 'string') reason += ` ${j.error}`;
    } catch {
      // not JSON
    }
    try {
      port.post({ t: 'close', code: ABNORMAL, reason: reason.slice(0, 120) } satisfies ChannelControl);
    } catch {
      // ignore
    }
    later(() => port.close(), CLOSE_WAIT_MS);
    markDone();
    return;
  }

  let sent = 0;
  let acked = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handlers: ChannelHandlers | undefined;
  const onSessionAbort = () => {
    ch.close(ABNORMAL, 'session closed');
    port.close();
  };
  const end = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    opts.sessionSignal?.removeEventListener('abort', onSessionAbort);
    markDone();
    queueMicrotask(() => {
      try {
        handlers?.close?.(code, reason);
      } catch {
        // channel already ended
      }
    });
  };
  const ch: Channel = {
    send(data) {
      if (closed) return;
      if (exceedsLimit(data, maxMessage)) {
        ch.close(TOO_BIG, 'message too big');
        return;
      }
      sent += channelSize(data);
      port.post(typeof data === 'string' ? data : compact(data));
    },
    get buffered() {
      return sent - acked;
    },
    close(code = 1000, reason = '') {
      if (closed) return;
      port.post({ t: 'close', code, reason } satisfies ChannelControl);
      timer = later(() => port.close(), CLOSE_WAIT_MS);
      end(code, reason);
    },
  };
  gone = () => {
    if (timer !== undefined) clearTimeout(timer);
    end(ABNORMAL, '');
  };
  const safely = (fn: () => void) => {
    try {
      fn();
    } catch {
      ch.close(INTERNAL, 'internal error');
    }
  };
  const take = (d: string | Uint8Array) => {
    if (closed) return;
    if (exceedsLimit(d, maxMessage)) return ch.close(TOO_BIG, 'message too big');
    safely(() => handlers?.message(d));
  };
  receive = (m) => {
    if (typeof m === 'string') return take(m);
    if (m instanceof ArrayBuffer || ArrayBuffer.isView(m)) return take(asBytes(m));
    if (!isChannelControl(m)) return;
    if (m.t === 'ack') {
      if (Number.isFinite(m.n) && m.n > 0) acked = Math.min(sent, acked + m.n);
      safely(() => handlers?.drain?.());
    } else if (m.t === 'oversize') {
      ch.close(TOO_BIG, 'message too big');
    } else if (m.t === 'close') {
      if (!closed) {
        port.post({ t: 'close', code: m.code, reason: m.reason } satisfies ChannelControl);
        timer = later(() => port.close(), CLOSE_WAIT_MS);
      }
      end(typeof m.code === 'number' ? m.code : 1005, typeof m.reason === 'string' ? m.reason : '');
    }
  };

  try {
    handlers = open(ch);
  } catch (e) {
    closed = true;
    markDone();
    port.post({ t: 'close', code: INTERNAL, reason: errMsg(e).slice(0, 120) } satisfies ChannelControl);
    later(() => port.close(), CLOSE_WAIT_MS);
    return;
  }
  opts.sessionSignal?.addEventListener('abort', onSessionAbort, { once: true });
  port.post({ t: 'open', protocol: '' } satisfies ChannelControl);
  for (const m of early.splice(0)) receive(m);
  if (earlyBytes > maxMessage) ch.close(TOO_BIG, 'message too big');
  if (closedEarly || opts.sessionSignal?.aborted) gone();
}

/** Client helper: performs an HTTP request over an established HublinkSession. */
export function sendHublinkRequest(
  session: HublinkSession,
  req: {
    method: string;
    url: string;
    headers?: Record<string, string> | [string, string][];
    body?: Uint8Array | string | ReadableStream<Uint8Array> | null;
    kind?: Extract<StreamKind, 'request' | 'upload' | 'download'>;
    signal?: AbortSignal;
  },
): Promise<Response> {
  const headers: [string, string][] = Array.isArray(req.headers) ? req.headers : Object.entries(req.headers ?? {});
  let bodyStream: ReadableStream<Uint8Array> | null = null;
  if (typeof req.body === 'string') {
    bodyStream = bytesStream(new Uint8Array(Buffer.from(req.body, 'utf8')));
  } else if (req.body instanceof Uint8Array) {
    bodyStream = bytesStream(req.body);
  } else if (req.body) {
    bodyStream = req.body;
  }
  const head: RequestHead = { method: req.method, url: req.url, headers, body: bodyStream !== null };
  const openPayload = Buffer.from(JSON.stringify({ t: 'request', head }), 'utf8');
  const stream = session.openStream({ kind: req.kind ?? 'request', payload: openPayload });
  const port = new HublinkStreamPort('client', stream);

  return new Promise<Response>((resolve, reject) => {
    const credit = new Credit(WINDOW);
    let inbound: Inbound | undefined;
    let settled = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      credit.end();
      req.signal?.removeEventListener('abort', abort);
      port.close();
    };
    const abort = () => {
      if (finished) return;
      port.post({ t: 'abort' } satisfies BridgeFrame);
      const e = new Error('aborted');
      inbound?.fail(e);
      if (!settled) {
        settled = true;
        reject(e);
      }
      finish();
    };
    port.listen(
      (m) => {
        if (!isBridgeFrame(m)) return;
        switch (m.t) {
          case 'head': {
            if (settled) return;
            settled = true;
            const empty = head.method === 'HEAD' || NULL_BODY.has(m.head.status);
            if (!empty) {
              inbound = new Inbound(
                (n) => port.post({ t: 'credit', n } satisfies BridgeFrame),
                () => abort(),
              );
            }
            resolve(
              new Response(inbound?.stream ?? null, {
                status: m.head.status,
                statusText: m.head.statusText,
                headers: m.head.headers,
              }),
            );
            if (empty) finish();
            return;
          }
          case 'chunk':
            inbound?.push(m.data);
            return;
          case 'end':
            inbound?.end();
            finish();
            return;
          case 'error': {
            const e = new Error(m.message);
            inbound?.fail(e);
            if (!settled) {
              settled = true;
              reject(e);
            }
            finish();
            return;
          }
          case 'credit':
            credit.give(m.n);
            return;
        }
      },
      () => {
        if (finished) return;
        const reason = port.closeReason;
        const e = new Error(reason ? `hublink stream closed: ${reason}` : 'hublink stream closed');
        inbound?.fail(e);
        if (!settled) {
          settled = true;
          reject(e);
        }
        finish();
      },
    );
    if (req.signal?.aborted) return abort();
    req.signal?.addEventListener('abort', abort, { once: true });
    if (!bodyStream) return;
    void pump(bodyStream, credit, (data) => port.post({ t: 'chunk', data } satisfies BridgeFrame))
      .then((complete) => {
        if (complete && !finished) port.post({ t: 'end' } satisfies BridgeFrame);
      })
      .catch(() => abort());
  });
}

export interface HublinkChannelClient {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Client helper: opens a WebSocket channel stream over an established HublinkSession. */
export function openHublinkChannel(
  session: HublinkSession,
  head: ChannelHead,
  on: { open?(): void; message(data: string | Uint8Array): void; close?(code: number, reason: string): void },
): HublinkChannelClient {
  const openPayload = Buffer.from(JSON.stringify({ t: 'channel', head }), 'utf8');
  const stream = session.openStream({ kind: 'channel', payload: openPayload });
  const port = new HublinkStreamPort('client', stream);
  let state: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  let unacked = 0;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  const ack = () => {
    if (ackTimer !== undefined) clearTimeout(ackTimer);
    ackTimer = undefined;
    if (unacked > 0 && state !== 'closed') port.post({ t: 'ack', n: unacked } satisfies ChannelControl);
    unacked = 0;
  };
  const ended = (code: number, reason: string) => {
    if (state === 'closed') return;
    state = 'closed';
    if (ackTimer !== undefined) clearTimeout(ackTimer);
    port.close();
    on.close?.(code, reason);
  };
  port.listen(
    (m) => {
      if (state === 'closed') return;
      if (typeof m === 'string' || m instanceof ArrayBuffer || ArrayBuffer.isView(m)) {
        const d = typeof m === 'string' ? m : asBytes(m);
        unacked += channelSize(d);
        if (unacked >= ACK_BYTES) ack();
        else ackTimer ??= later(ack, 0);
        on.message(d);
        return;
      }
      if (!isChannelControl(m)) return;
      if (m.t === 'open' && state === 'connecting') {
        state = 'open';
        on.open?.();
      } else if (m.t === 'close') {
        ended(m.code, m.reason);
      }
    },
    () => ended(ABNORMAL, ''),
  );
  return {
    send(data) {
      if (state === 'open') port.post(typeof data === 'string' ? data : compact(data));
    },
    close(code = 1000, reason = '') {
      if (state === 'closed' || state === 'closing') return;
      state = 'closing';
      port.post({ t: 'close', code, reason } satisfies ChannelControl);
      later(() => ended(code, reason), CLOSE_WAIT_MS);
    },
  };
}
