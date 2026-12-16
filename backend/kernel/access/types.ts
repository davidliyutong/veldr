export {
  DEVICE_CLASSES,
  isDeviceClass,
  codeDeadline,
  type DeviceClass,
  type PendingPairRequest,
  type SubmitPairRequestInput,
  type ApprovedPairDevice,
  type PairCodeView,
  type PairCodeTransport,
  type LiveCode,
  type WaitingCode,
  type ClaimedCode,
  type ApprovedCode,
  type ClosedCode,
} from '../../../packages/hub-contract/src/pairing.ts';

/** Pending pairing request limits: at most 16 pending entries, 24h TTL. */
export const MAX_PENDING_PAIR_REQUESTS = 16;
export const PAIR_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

/** One-time pairing codes: how long an issued code can be claimed, how long
 * the hub has to decide after a device claimed it, and how many
 * codes may be live at once. */
export const PAIR_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIR_CODE_APPROVAL_MS = 5 * 60 * 1000;
export const MAX_LIVE_PAIR_CODES = 4;
/** Wrong codes allowed per window: from one remote address, and on the whole hub. */
export const PAIR_CODE_FAILURE_WINDOW_MS = 5 * 60 * 1000;
export const MAX_PAIR_CODE_FAILURES_PER_REMOTE = 5;
export const MAX_PAIR_CODE_FAILURES_PER_HUB = 10;
/** Concurrent hublink sessions in the pairing-only mode, so paired devices keep the other slots. */
export const DEFAULT_MAX_PAIRING_SESSIONS = 4;

export const OWNER_USER = 'owner';

/** What changed: pair_code is the pairing codes, remote the hub's remote
 * publishing (its SSH and WSS endpoints and pairing policy), devices the
 * paired device registrations or revocations. */
export type AccessChangeKind = 'pair_request' | 'pair_code' | 'remote' | 'devices';

export interface AccessChangeEvent {
  rev: number;
  kind: AccessChangeKind;
}
