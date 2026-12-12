// Unified server and client WebSocket channel bridging over ports (Hublink L1
// streams and MessagePorts).
import type { Channel, ChannelHandlers, ChannelOpen } from '../../channel';
import { HublinkStreamPort } from '../../../shared/proto/hublink/streamport';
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

/** Gives the peer time to receive a refusal before releasing this port. */
export function refuseChannel(port: StreamPort, reason: string): void {
  try {
    port.post({ t: 'close', code: ABNORMAL, reason } satisfies ChannelControl);
  } catch {
    port.close();
    return;
  }
  later(() => port.close(), CLOSE_WAIT_MS);
}

/** Server side of a WebSocket channel over a bridged stream/port. */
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
    refuseChannel(port, reason.slice(0, 120));
    markDone();
    return;
  }

  let sent = 0;
  let acked = 0;
  let closed = false;
  let timer: Timer;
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

/** Client side of a WebSocket channel over an already-opened bridged stream/port. */
export function channelClient(
  port: StreamPort,
  on: { open?(): void; message(data: string | Uint8Array): void; close?(code: number, reason: string): void },
): HublinkChannelClient {
  let state: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  let unacked = 0;
  let ackTimer: Timer;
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
        ended(typeof m.code === 'number' ? m.code : 1005, typeof m.reason === 'string' ? m.reason : '');
      }
    },
    () => ended(ABNORMAL, port.closeReason || ''),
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

/** Client helper: opens a WebSocket channel stream over an established HublinkSession or Multiplexer. */
export function openHublinkChannel(
  session: StreamOpener,
  head: ChannelHead,
  on: { open?(): void; message(data: string | Uint8Array): void; close?(code: number, reason: string): void },
): HublinkChannelClient {
  const openPayload = utf8Encoder.encode(JSON.stringify({ t: 'channel', head }));
  const stream = session.openStream({ kind: 'channel', payload: openPayload });
  const port = new HublinkStreamPort('client', stream);
  return channelClient(port, on);
}
