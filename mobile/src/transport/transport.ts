// Browser-compatible hublink L0 Transport interface (PLAN.md §6.2 & §8.4).
// Wire-compatible with `backend/shared/proto/hublink/transport.ts`.

export type LaneClass = 'control' | 'events' | 'bulk';

export const LANE_CLASSES: readonly LaneClass[] = ['control', 'events', 'bulk'] as const;

export const LANE_ID: Readonly<Record<LaneClass, number>> = {
  control: 0,
  events: 1,
  bulk: 2,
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

export interface Lane {
  send(msg: Uint8Array): boolean;
  onDrain(fn: () => void): void;
  onMessage(fn: (msg: Uint8Array) => void): void;
}

export type MobileTransportKind = 'rtc' | 'wss' | 'memory';

export interface Transport {
  readonly lanes: Record<LaneClass, Lane>;
  readonly maxMessage: number;
  readonly kind: MobileTransportKind;
  close(reason?: string): void;
  onClose(fn: (reason: string) => void): void;
}

export const MIN_MAX_MESSAGE = 65536;

export function isSinglePipe(transport: Transport): boolean {
  return transport.lanes.control === transport.lanes.events && transport.lanes.events === transport.lanes.bulk;
}

export class MobileTransportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MobileTransportError';
    this.code = code;
  }
}
