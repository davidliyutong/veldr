// L0 Transport interface matching hublink (PLAN.md §6.2) with the optional
// unordered, non-retransmitting `media` lane for GUI window video (PLAN.md §8.1, §12).
//
// This module is intentionally zero-import and structurally identical to
// `backend/shared/proto/hublink/transport.ts` so `hublink-transports` unifies
// cleanly into `hublink/` in Wave 2 without breaking L1/L2 callers.

export type LaneClass = 'control' | 'events' | 'bulk';

export const LANE_CLASSES: readonly LaneClass[] = ['control', 'events', 'bulk'] as const;

export const LANE_ID: Readonly<Record<LaneClass, number>> = {
  control: 0,
  events: 1,
  bulk: 2,
};

/** Optional 4th lane ID for unordered, non-retransmitting GUI video frames over WebRTC. */
export const MEDIA_LANE_ID = 3;

export type AllLaneClass = LaneClass | 'media';

export const ALL_LANE_ID: Readonly<Record<AllLaneClass, number>> = {
  control: 0,
  events: 1,
  bulk: 2,
  media: 3,
};

export function laneFromId(id: number): LaneClass | undefined {
  switch (id) {
    case 0:
      return 'control';
    case 1:
      return 'events';
    case 2:
      return 'bulk';
    default:
      return undefined;
  }
}

export function allLaneFromId(id: number): AllLaneClass | undefined {
  if (id === MEDIA_LANE_ID) return 'media';
  return laneFromId(id);
}

export interface Lane {
  /** Enqueues a single message on this lane. Returns false when the lane
   * exceeds its high-water mark; the caller should pause sending on this lane
   * until onDrain fires. */
  send(msg: Uint8Array): boolean;
  /** Registers a callback invoked when the lane drains after backpressure. */
  onDrain(fn: () => void): void;
  /** Sets the active receiver for messages arriving on this lane, replacing
   * any previous receiver (used when L2 transitions from handshake to data). */
  onMessage(fn: (msg: Uint8Array) => void): void;
}

export type TransportKind = 'stdio' | 'socket' | 'ssh' | 'memory' | 'rtc' | 'wss' | (string & {});

export interface Transport {
  /** On single-pipe transports (stdio, socket, ssh, wss), all three keys return
   * the same Lane instance. On multi-lane transports (memory, rtc), each key is
   * an independent ordered reliable Lane. */
  readonly lanes: Record<LaneClass, Lane>;
  /** Optional unordered, non-retransmitting Lane (`ordered: false, maxRetransmits: 0`)
   * carrying GUI window video frames on WebRTC transports (PLAN.md §8.1, §12). */
  readonly media?: Lane;
  /** Maximum size of a single transport message in bytes; at least 65536 (64 KiB). */
  readonly maxMessage: number;
  readonly kind: TransportKind;
  close(reason?: string): void;
  onClose(fn: (reason: string) => void): void;
}

/** Minimum Transport.maxMessage required by hublink (64 KiB). */
export const MIN_MAX_MESSAGE = 65536;

/** True when all three core lanes share a single underlying pipe. */
export function isSinglePipe(transport: Transport): boolean {
  return transport.lanes.control === transport.lanes.events && transport.lanes.events === transport.lanes.bulk;
}
