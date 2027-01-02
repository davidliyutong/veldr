// Stream multiplexer abstraction shared by the hub and machine agents.
// Node APIs only: runs under both Bun and Electron (Node).
import type { Duplex } from 'node:stream';

export type TransportKind = 'yamux' | 'quic';

/** Native handle + any already-buffered bytes handed off for zero-copy
 * Rust `net-splice` point-to-point raw byte relays. */
export interface NativeSpliceHandoff {
  readonly owner?: 'service';
  readonly handle: number;
  readonly initialReadBytes?: Buffer;
  /** Resets the underlying native stream and unregisters its splice handle if
   * the handoff is aborted before `spliceStreams` consumes it. */
  readonly abort?: () => void;
}

/** A bidirectional byte stream multiplexed over a StreamMux (Node Duplex with
 * standard half-close via end() and abort/reset via destroy()). */
export interface MuxStream extends Duplex {
  /** Lets the peer send up to bytes unread on this stream, where the
   * multiplexer has per-stream windows (yamux); never shrinks them. */
  growWindow?(bytes: number): void;
  readControlLine?(max: number): Promise<string>;
  pipeLoopback?(port: number, signal: AbortSignal): Promise<void>;
  /** Transfer the authorized open file to the owning node, never its path. */
  sendFile?(fd: number, range: { offset: number; length: number } | { offset: number; limit: number }): void;
  /** Transfers ownership of the underlying native stream to `net-splice`,
   * cancelling any in-flight JS read without dropping buffered bytes. */
  takeNativeSpliceHandle?(): Promise<NativeSpliceHandoff | null>;
}

/** A stream multiplexer carrying hub↔agent streams (Yamux over SSH/unix, or
 * in-process Rust QUIC via `native-addon`). */
export interface StreamMux {
  readonly kind: TransportKind;
  readonly closed: boolean;
  open(): Promise<MuxStream>;
  accept(): Promise<MuxStream>;
  close(): void;
  onClose(fn: () => void): void;
  ping?(timeoutMs?: number): Promise<number>;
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
