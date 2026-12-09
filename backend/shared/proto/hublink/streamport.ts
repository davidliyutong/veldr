// A hublink L1 stream as a bridge port (bridgewire.ts Port): the hub's side
// of a bridged stream (role server, backend/kernel/hublink/server) and a
// client's (role client: the hub dialing another hub, and the desktop
// shell's remote hub windows, desktop/src/remoteRouter.ts).
import { CancelCode } from './frame';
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

const OVERSIZE_JSON = Buffer.from(JSON.stringify({ t: 'oversize' } satisfies ChannelControl), 'utf8');

/** Adapts a hublink MuxStream to the bridge's Port interface. */
export class HublinkStreamPort implements Port {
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
