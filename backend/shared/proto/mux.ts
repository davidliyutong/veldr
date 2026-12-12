// Stream multiplexer abstraction shared by the hub and machine agents.
// Node APIs only: runs under both Bun and Electron (Node).
import type { Duplex } from 'node:stream';

export type TransportKind = 'yamux' | 'quic';

/** A bidirectional byte stream multiplexed over a StreamMux (Node Duplex with
 * standard half-close via end() and abort/reset via destroy()). */
export interface MuxStream extends Duplex {
  /** Lets the peer send up to bytes unread on this stream, where the
   * multiplexer has per-stream windows (yamux); never shrinks them. */
  growWindow?(bytes: number): void;
}

/** A stream multiplexer carrying hub↔agent streams (Yamux over SSH/unix, or
 * QUIC over the native/quic stdio helper). */
export interface StreamMux {
  readonly kind: TransportKind;
  readonly closed: boolean;
  open(): Promise<MuxStream>;
  accept(): Promise<MuxStream>;
  close(): void;
  onClose(fn: () => void): void;
  ping?(timeoutMs?: number): Promise<number>;
  sendDatagram?(data: Uint8Array): boolean;
  onDatagram?(fn: (data: Uint8Array) => void): () => void;
}

/** Distinguishes a StreamMux from a raw Duplex connection. */
export function isStreamMux(v: unknown): v is StreamMux {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Partial<StreamMux>;
  return (
    (o.kind === 'yamux' || o.kind === 'quic') &&
    typeof o.closed === 'boolean' &&
    typeof o.open === 'function' &&
    typeof o.accept === 'function' &&
    typeof o.close === 'function' &&
    typeof o.onClose === 'function'
  );
}
