// A hublink L1 stream as a bridge port (bridgewire.ts Port): used by the hub's
// hublink server, the desktop app's stdio mux, remote hub windows, the Mobile
// PWA, and E2E harnesses.
//
// Zero Node APIs: uses TextEncoder / TextDecoder so browser bundles (Mobile
// PWA) import it directly.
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

/** Adapts a hublink MuxStream to the bridge's Port interface. */
export class HublinkStreamPort implements Port {
  readonly id: number;
  readonly streamKind: StreamKind;
  private readonly role: 'client' | 'server';
  private readonly stream: MuxStream;
  private readonly maxMessage: number;
  private readonly maxFrame: number;
  private onMessage?: (data: unknown) => void;
  private onClose?: () => void;
  private readonly pending: unknown[] = [];
  private localClosed = false;
  private remoteClosed = false;
  private closeDelivered = false;
  private _closeReason = '';

  constructor(role: 'client' | 'server', stream: MuxStream, maxMessage: number = MAX_MESSAGE, maxFrame: number = Infinity) {
    this.id = stream.id;
    this.streamKind = stream.kind;
    this.role = role;
    this.stream = stream;
    this.maxMessage = maxMessage;
    this.maxFrame = maxFrame;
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

  pause(): void {
    if (!this.localClosed && !this.remoteClosed) this.stream.pause(isBypassBridgeControl);
  }

  resume(): void {
    if (!this.localClosed && !this.remoteClosed) this.stream.resume();
  }

  post(msg: unknown): void {
    if (this.localClosed || this.remoteClosed) return;
    if (typeof msg === 'string') {
      if (msg.length > this.maxMessage || msg.length > this.maxFrame) {
        this.rejectOversize();
        return;
      }
      const buf = utf8Encoder.encode(msg);
      if (buf.byteLength > this.maxMessage || buf.byteLength > this.maxFrame) {
        this.rejectOversize();
        return;
      }
      this.stream.trySend(buf, { aux: AUX_TEXT });
      return;
    }
    if (msg instanceof Uint8Array || msg instanceof ArrayBuffer || ArrayBuffer.isView(msg)) {
      const b = asBytes(msg);
      if (b.byteLength > this.maxMessage || b.byteLength > this.maxFrame) {
        this.rejectOversize();
        return;
      }
      this.stream.trySend(b, { aux: AUX_BYTES });
      return;
    }
    if (typeof msg === 'object' && msg !== null && (msg as { t?: unknown }).t === 'chunk') {
      const b = asBytes((msg as BridgeFrame & { t: 'chunk' }).data);
      if (b.byteLength > this.maxMessage || b.byteLength > this.maxFrame) {
        this.close();
        return;
      }
      this.stream.trySend(b, { aux: AUX_CHUNK });
      return;
    }
    const json = utf8Encoder.encode(JSON.stringify(msg));
    if (json.byteLength > this.maxMessage || json.byteLength > this.maxFrame) {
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
    const closeCtrl = utf8Encoder.encode(JSON.stringify({ t: 'close', code: TOO_BIG, reason: 'message too big' } satisfies ChannelControl));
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
        msg = utf8Decoder.decode(payload);
        break;
      case AUX_BYTES:
        // MuxStream.handleData already hands off a freshly owned Uint8Array.
        msg = payload;
        break;
      case AUX_CHUNK:
        msg = { t: 'chunk', data: payload } satisfies BridgeFrame;
        break;
      case AUX_JSON:
        try {
          msg = JSON.parse(utf8Decoder.decode(payload));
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
