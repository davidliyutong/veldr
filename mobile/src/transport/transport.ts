// Browser-compatible hublink L0 Transport interface (PLAN.md §6.2 & §8.4).
// Re-exports shared L0 types & helpers from `backend/shared/proto/hublink/transport.ts`.

import {
  firstControl,
  DEFAULT_PENDING_BYTES,
  LaneReceiver,
  LANE_CLASSES,
  LANE_ID,
  MIN_MAX_MESSAGE,
  isSinglePipe,
  laneFromId,
  type Lane,
  type LaneClass,
  type Transport as BaseTransport,
} from '../../../backend/shared/proto/hublink/transport.ts';

export {
  firstControl,
  DEFAULT_PENDING_BYTES,
  LaneReceiver,
  LANE_CLASSES,
  LANE_ID,
  MIN_MAX_MESSAGE,
  isSinglePipe,
  laneFromId,
  type Lane,
  type LaneClass,
};

export type MobileTransportKind = 'rtc' | 'wss' | 'memory';

export interface Transport extends BaseTransport {
  readonly kind: MobileTransportKind;
}

export class MobileTransportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'MobileTransportError';
    this.code = code;
  }
}
