// A hublink L1 stream as a bridge port (bridgewire.ts Port): used by the hub's
// hublink server, the desktop app's stdio mux, remote hub windows, the Mobile
// PWA, and E2E harnesses.
//
// Zero Node APIs: uses TextEncoder / TextDecoder so browser bundles (Mobile
// PWA) import it directly.
import { requestStreams, type BodyTransfer } from './bridge/transfer';
import { CancelCode, type StreamKind } from './frame';
import type { MuxStream } from './mux';
import {
  AUX_BYTES,
  AUX_CHUNK,
  AUX_JSON,
  AUX_TEXT,
  MAX_MESSAGE,
  TOO_BIG,
  asBytes,
  type BridgeFrame,
  type ChannelControl,
  type RawPort,
  type Port,
} from './bridgewire';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

const OVERSIZE_JSON = utf8Encoder.encode(JSON.stringify({ t: 'oversize' } satisfies ChannelControl));
const MAX_BYPASS_CONTROL_BYTES = 256;

/** Allows small opposite-direction HTTP bridge control frames (`credit` for
 * the reverse body pump and `abort` for prompt cancellation, including older
 * peers that emit `{t:'abort'}` + FIN without L1 CANCEL) to bypass receive-side
 * pause while keeping `chunk`, `end` and `error` strictly ordered and bounded. */
function isBypassBridgeControl(payload: Uint8Array, aux: number): boolean {
  if (aux !== AUX_JSON || payload.byteLength === 0 || payload.byteLength > MAX_BYPASS_CONTROL_BYTES) return false;
  try {
    const parsed = JSON.parse(utf8Decoder.decode(payload)) as { t?: unknown } | null;
    return typeof parsed === 'object' && parsed !== null && (parsed.t === 'credit' || parsed.t === 'abort');
  } catch {
    return false;
  }
}

type PortState = { kind: 'waiting' } | { kind: 'listening'; closed(): void } | { kind: 'ended' | 'notified'; reason: string };

/** Adapts a hublink MuxStream to the bridge's Port interface. */
const links = new WeakMap<object, MuxStream>();
/** A lifetime wrapper delegates to the exact same channel. Keep its
 * immutable stream identity without exposing it to the plugin. */
export function inheritLink(source: object, wrapped: object) {
  const stream = links.get(source);
  if (stream) links.set(wrapped, stream);
}
export const linkOf = (channel: object) => links.get(channel);
export class HublinkStreamPort implements RawPort {
  bindChannel(channel: object) {
    links.set(channel, this.stream);
  }
  readonly id: number;
  readonly streamKind: StreamKind;
  readonly takeClientEndpoint?: Port['takeClientEndpoint'];
  private readonly role: 'client' | 'server';
  private readonly stream: MuxStream;
  private readonly limit: number;
  private state: PortState = { kind: 'waiting' };
  private reservedBody?: BodyTransfer;

  constructor(role: 'client' | 'server', stream: MuxStream, maxMessage: number = MAX_MESSAGE, maxFrame: number = Infinity) {
    this.id = stream.id;
    this.streamKind = stream.kind;
    this.role = role;
    this.stream = stream;
    if (role === 'client') this.takeClientEndpoint = stream.takeClientEndpoint?.bind(stream);
    this.limit = Math.min(maxMessage, maxFrame);
    stream.onEnd(() => this.finish('remote'));
    stream.onCancel((_code, reason) => this.finish('remote', reason));
  }

  bindRequest(request: Request) {
    requestStreams.set(request, this.stream);
  }

  reserveBody() {
    const body = this.stream.reserveBody?.();
    if (body) this.reservedBody = body;
    return body;
  }

  get closeReason(): string {
    return 'reason' in this.state ? this.state.reason : '';
  }

  private get active(): boolean {
    return this.state.kind === 'waiting' || this.state.kind === 'listening';
  }

  pause(): void {
    if (this.active) this.stream.pause(isBypassBridgeControl);
  }

  resume(): void {
    if (this.active) this.stream.resume();
  }

  post(msg: unknown): void {
    if (!this.active) return;
    let data: Uint8Array;
    let aux: number;
    if (typeof msg === 'string') {
      if (msg.length > this.limit) return this.rejectOversize();
      data = utf8Encoder.encode(msg);
      aux = AUX_TEXT;
    } else if (msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
      data = asBytes(msg);
      aux = AUX_BYTES;
    } else if (typeof msg === 'object' && msg !== null && (msg as { t?: unknown }).t === 'chunk') {
      data = asBytes((msg as BridgeFrame & { t: 'chunk' }).data);
      aux = AUX_CHUNK;
    } else {
      data = utf8Encoder.encode(JSON.stringify(msg));
      aux = AUX_JSON;
    }
    this.postRaw(aux, data);
  }

  postRaw(aux: number, data: Uint8Array): void {
    if (!this.active) return;
    if (data.byteLength > this.limit) {
      if (aux === AUX_TEXT || aux === AUX_BYTES) this.rejectOversize();
      else this.close();
      return;
    }
    this.stream.trySend(data, { aux });
  }

  private rejectOversize(): void {
    if (this.role === 'client') {
      this.stream.trySend(OVERSIZE_JSON, { aux: AUX_JSON });
      return;
    }
    const closeCtrl = utf8Encoder.encode(JSON.stringify({ t: 'close', code: TOO_BIG, reason: 'message too big' } satisfies ChannelControl));
    this.stream.trySend(closeCtrl, { aux: AUX_JSON });
    this.close();
  }

  listenRaw(onFrame: (aux: number, data: Uint8Array) => void, closed: () => void): void {
    const state = this.state;
    if (state.kind === 'notified') return;
    if (state.kind === 'ended') {
      this.state = { kind: 'notified', reason: state.reason };
      queueMicrotask(closed);
      return;
    }
    // Until now the mux owns queued data, flow credit and the trailing FIN.
    this.state = { kind: 'listening', closed };
    this.stream.onMessage((payload, aux) => {
      if (!this.active) return;
      onFrame(aux, payload);
    });
  }

  listen(message: (data: unknown) => void, closed: () => void): void {
    this.listenRaw((aux, payload) => {
      switch (aux) {
        case AUX_TEXT:
          return message(utf8Decoder.decode(payload));
        case AUX_BYTES:
          return message(payload);
        case AUX_CHUNK:
          return message({ t: 'chunk', data: payload } satisfies BridgeFrame);
        case AUX_JSON: {
          let data: unknown;
          try {
            data = JSON.parse(utf8Decoder.decode(payload));
          } catch {
            return;
          }
          message(data);
        }
      }
    }, closed);
  }

  close(): void {
    this.finish('local');
  }

  cancel(reason = ''): void {
    this.finish('cancel', reason);
  }

  private finish(source: 'local' | 'remote' | 'cancel', reason = ''): void {
    const state = this.state;
    if (state.kind !== 'listening' && state.kind !== 'waiting') return;
    this.state = { kind: state.kind === 'waiting' ? 'ended' : 'notified', reason };
    if (source === 'cancel') {
      this.stream.cancel(CancelCode.CANCELLED, reason);
    } else {
      this.stream.end();
      if (source === 'local') {
        // A paused reader can leave the peer's FIN behind abandoned data.
        // Detach unattached native streams with discard so Rust does not pump dropped chunks over IPC.
        if (this.reservedBody) {
          this.reservedBody.workspace(true);
        } else if (state.kind === 'waiting' && this.stream.reserveBody) {
          try {
            this.stream.reserveBody().workspace(true);
          } catch {
            // Reader already selected externally.
          }
        }
        this.stream.onMessage(() => {});
        this.stream.resume();
      }
    }
    if (state.kind === 'listening') {
      if (source === 'remote') state.closed();
      else queueMicrotask(state.closed);
    }
  }
}
