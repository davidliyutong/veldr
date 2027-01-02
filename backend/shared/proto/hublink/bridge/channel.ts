// Unified server and client WebSocket channel bridging over ports (Hublink L1
// streams and MessagePorts).
import type { Channel, ChannelHandlers, ChannelOpen, Message } from '../../channel';
import { MAX_PENDING_MESSAGES } from '../transport';
import { HublinkStreamPort } from '../streamport';
import {
  ABNORMAL,
  ACK_BYTES,
  CLOSE_WAIT_MS,
  INTERNAL,
  MAX_MESSAGE,
  TOO_BIG,
  asBytes,
  channelSize,
  compact,
  errMsg,
  exceedsLimit,
  isChannelControl,
  restartClose,
  later,
  utf8Encoder,
  type ChannelControl,
  type ChannelHead,
  type HublinkChannelClient,
  type StreamOpener,
  type StreamPort,
  type Timer,
  type Upgrade,
} from './wire';

type Ack = Extract<ChannelControl, { t: 'ack' }>;
type Opening = {
  kind: 'opening' | 'overflow';
  request: AbortController;
  queue: (Message | Ack)[];
  bytes: number;
  handlers?: ChannelHandlers;
};
type ChannelState = Opening | { kind: 'open'; handlers: ChannelHandlers } | { kind: 'closing'; timer: Timer } | { kind: 'closed' };

function message(data: unknown): Message | undefined {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return asBytes(data);
}

function closeFrame(code: number, reason: string): ChannelControl {
  return { t: 'close', code, reason };
}

function channelWriter(port: StreamPort, failed: () => void) {
  return (data: Message | ChannelControl) => {
    try {
      port.post(data);
      return true;
    } catch {
      failed();
      return false;
    }
  };
}

/** Gives the peer time to receive a refusal before releasing this port. */
export function refuseChannel(port: StreamPort, reason: string): void {
  const timer = later(() => port.close(), CLOSE_WAIT_MS);
  try {
    port.listen(
      () => {},
      () => clearTimeout(timer),
    );
    port.post(closeFrame(ABNORMAL, reason));
  } catch {
    clearTimeout(timer);
    port.close();
  }
}

/** Server side of a WebSocket channel over a bridged stream/port. */
export async function serveHublinkChannel(
  port: StreamPort,
  head: ChannelHead,
  handle: (req: Request, upgrade: Upgrade) => Promise<Response>,
  opts: { maxMessage?: number; sessionSignal?: AbortSignal; onDone?: () => void } = {},
): Promise<void> {
  const maxMessage = opts.maxMessage ?? MAX_MESSAGE;
  const opening: Opening = { kind: 'opening', request: new AbortController(), queue: [], bytes: 0 };
  let state: ChannelState = opening;
  let buffered = 0;

  const gone = () => finish('port', ABNORMAL, '');
  const abort = () => finish('session', ABNORMAL, 'session closed');
  const post = channelWriter(port, () => {
    gone();
    port.close();
  });
  const finish = (source: 'port' | 'channel' | 'session', code: number, reason: string) => {
    const prior = state;
    if (prior.kind === 'closed') return;
    if (prior.kind === 'closing') {
      if (source === 'port') {
        clearTimeout(prior.timer);
        state = { kind: 'closed' };
      }
      return;
    }
    state = source === 'channel' ? { kind: 'closing', timer: later(() => port.close(), CLOSE_WAIT_MS) } : { kind: 'closed' };
    opts.sessionSignal?.removeEventListener('abort', abort);
    if (prior.kind !== 'open') {
      prior.queue.length = 0;
      prior.request.abort();
    }
    // An opener can close synchronously before returning its handlers.
    queueMicrotask(() => {
      try {
        prior.handlers?.close?.(code, reason);
      } catch {
        // A failed close callback must not end a sibling channel.
      }
    });
    opts.onDone?.();
    if (source === 'port') return;
    if (post(closeFrame(code, reason)) && source === 'session') port.close();
  };

  // A plugin may send its snapshot synchronously from the opener.
  // Announce before the first frame, but never for a bare refusal.
  let announced = false;
  const announce = () => {
    if (announced) return true;
    announced = true;
    return post({ t: 'open', protocol: '' });
  };
  const ch: Channel = {
    send(data) {
      if (state.kind === 'closed' || state.kind === 'closing') return;
      if (exceedsLimit(data, maxMessage)) return ch.close(TOO_BIG, 'message too big');
      if (state === opening && !announce()) return;
      buffered += channelSize(data);
      post(typeof data === 'string' ? data : compact(data));
    },
    get buffered() {
      return buffered;
    },
    close(code = 1000, reason = '') {
      finish('channel', code, reason);
    },
  };
  if (port instanceof HublinkStreamPort) port.bindChannel(ch);
  const take = (data: Message | Ack) => {
    if (state.kind !== 'open') return;
    try {
      if (isChannelControl(data)) {
        buffered = Math.max(0, buffered - data.n);
        state.handlers.drain?.();
      } else if (exceedsLimit(data, maxMessage)) {
        ch.close(TOO_BIG, 'message too big');
      } else state.handlers.message(data);
    } catch {
      ch.close(INTERNAL, 'internal error');
    }
  };
  const receive = (raw: unknown) => {
    if (state.kind === 'closed' || state.kind === 'closing') return;
    let data: Message | Ack;
    if (isChannelControl(raw)) {
      if (raw.t === 'close')
        return ch.close(typeof raw.code === 'number' ? raw.code : 1005, typeof raw.reason === 'string' ? raw.reason : '');
      if (raw.t === 'oversize') {
        if (state.kind === 'open') ch.close(TOO_BIG, 'message too big');
        else state.kind = 'overflow';
        return;
      }
      if (raw.t !== 'ack' || !Number.isFinite(raw.n) || raw.n <= 0) return;
      data = { t: 'ack', n: raw.n };
    } else {
      const msg = message(raw);
      if (msg === undefined) return;
      data = msg;
    }
    if (state.kind === 'open') return take(data);
    if (state.kind === 'overflow') return;
    // ACKs use JS string lengths on the wire. Pending input is bounded by
    // UTF-8 bytes and by count, including controls and empty messages.
    const size =
      typeof data === 'string'
        ? data.length > maxMessage
          ? data.length
          : utf8Encoder.encode(data).byteLength
        : data instanceof Uint8Array
          ? data.byteLength
          : 0;
    if (state.queue.length >= MAX_PENDING_MESSAGES || state.bytes + size > maxMessage) {
      state.kind = 'overflow';
      return;
    }
    state.bytes += size;
    state.queue.push(data);
  };

  if (opts.sessionSignal?.aborted) return abort();
  opts.sessionSignal?.addEventListener('abort', abort, { once: true });
  let open: ChannelOpen | undefined;
  const upgrade: Upgrade = (o) => {
    open = o;
    return new Response(null, { status: 200 });
  };
  let res: Response | undefined;
  try {
    port.listen(receive, gone);
    if (state !== opening) return;
    const req = new Request(head.url, { headers: head.headers, signal: opening.request.signal });
    if (port instanceof HublinkStreamPort) port.bindRequest(req);
    res = await handle(req, upgrade);
  } catch {
    open = undefined;
  }
  if (state !== opening) {
    void res?.body?.cancel().catch(() => {});
    return;
  }
  if (!open) {
    let reason = `refused ${res?.status ?? 500}`;
    try {
      const j = (await res?.json()) as { error?: unknown } | undefined;
      if (typeof j?.error === 'string') reason += ` ${j.error}`;
    } catch {
      // The response need not be JSON.
    }
    ch.close(ABNORMAL, reason.slice(0, 120));
    return;
  }

  try {
    opening.handlers = open(ch);
  } catch (e) {
    ch.close(INTERNAL, errMsg(e).slice(0, 120));
    return;
  }
  if (state !== opening) return;
  state = { kind: 'open', handlers: opening.handlers };
  announce();
  for (const data of opening.queue) take(data);
  opening.queue.length = 0;
  if (opening.kind === 'overflow') ch.close(TOO_BIG, 'message too big');
}

/** Client side of a WebSocket channel over an already-opened bridged stream/port. */
export function channelClient(
  port: StreamPort,
  on: { open?(): void; message(data: string | Uint8Array): void; close?(code: number, reason: string): void },
): HublinkChannelClient {
  let state: { kind: 'connecting' | 'open' | 'closed' } | { kind: 'closing'; timer: Timer } = { kind: 'connecting' };
  let unacked = 0;
  let ackTimer: Timer;
  const ended = (code: number, reason: string) => {
    if (state.kind === 'closed') return;
    if (state.kind === 'closing') clearTimeout(state.timer);
    state = { kind: 'closed' };
    clearTimeout(ackTimer);
    port.close();
    on.close?.(code, reason);
  };
  const gone = () => ended(restartClose(port.closeReason)?.code ?? ABNORMAL, port.closeReason || '');
  const post = channelWriter(port, gone);
  const ack = () => {
    clearTimeout(ackTimer);
    ackTimer = undefined;
    const n = unacked;
    unacked = 0;
    if (n > 0 && state.kind !== 'closed') post({ t: 'ack', n });
    return state.kind !== 'closed';
  };
  port.listen((m) => {
    if (state.kind === 'closed') return;
    const data = message(m);
    if (data !== undefined) {
      unacked += channelSize(data);
      if (unacked >= ACK_BYTES) {
        if (!ack()) return;
      } else ackTimer ??= later(ack, 0);
      on.message(data);
    } else if (isChannelControl(m)) {
      if (m.t === 'open' && state.kind === 'connecting') {
        state = { kind: 'open' };
        on.open?.();
      } else if (m.t === 'close') {
        ended(typeof m.code === 'number' ? m.code : 1005, typeof m.reason === 'string' ? m.reason : '');
      }
    }
  }, gone);
  return {
    send(data) {
      if (state.kind === 'open') post(typeof data === 'string' ? data : compact(data));
    },
    close(code = 1000, reason = '') {
      if (state.kind === 'closed' || state.kind === 'closing') return;
      state = { kind: 'closing', timer: later(() => ended(code, reason), CLOSE_WAIT_MS) };
      post(closeFrame(code, reason));
    },
  };
}

/** A renderer can own the channel client at the other end of a MessagePort. */
export function openHublinkChannelPort(session: StreamOpener, head: ChannelHead): StreamPort {
  const payload = utf8Encoder.encode(JSON.stringify({ t: 'channel', head }));
  return new HublinkStreamPort('client', session.openStream({ kind: 'channel', payload }));
}

export function openHublinkChannel(
  session: StreamOpener,
  head: ChannelHead,
  on: Parameters<typeof channelClient>[1],
): HublinkChannelClient {
  return channelClient(openHublinkChannelPort(session, head), on);
}
