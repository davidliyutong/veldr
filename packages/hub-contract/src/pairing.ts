export const DEVICE_CLASSES = ['desktop', 'mobile'] as const;
export type DeviceClass = (typeof DEVICE_CLASSES)[number];

export const isDeviceClass = (v: unknown): v is DeviceClass => typeof v === 'string' && (DEVICE_CLASSES as readonly string[]).includes(v);

// The Cloud uses base64url, while the Hub stores lowercase hexadecimal.
// 32 bytes in base64(url) is 42 full 6-bit chars + 1 char carrying the final
// 4 bits with 2 zero trailing bits (values 0, 4, 8, ..., 60 -> AEIMQUYcgkosw048).
const BASE64_32B_RE = /^(?:[A-Za-z0-9+/]{42}|[A-Za-z0-9_-]{42})[AEIMQUYcgkosw048]=?$/;

export function normalizeX25519Pubkey(raw: unknown): string | null {
  const hex = (b: number) => b.toString(16).padStart(2, '0');
  if (raw instanceof Uint8Array) return raw.length === 32 ? Array.from(raw, hex).join('') : null;
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (/^[a-f0-9]{64}$/i.test(key)) return key.toLowerCase();
  if (!BASE64_32B_RE.test(key)) return null;
  const bytes = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
  return Array.from(bytes, (c) => hex(c.charCodeAt(0))).join('');
}

/** Characters in a pairing code, without separators. */
export const PAIR_CODE_LENGTH = 10;
/** Crockford's base32: digits and letters without I, L, O and U. */
export const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A pairing code in canonical form: uppercased, without spaces or dashes,
 * O read as 0 and I or L as 1. '' when its length or a character is wrong. */
export function normalizePairingCode(input: string): string {
  let out = '';
  for (const ch of input.toUpperCase()) {
    if (ch === '-' || /\s/.test(ch)) continue;
    const c = ch === 'O' ? '0' : ch === 'I' || ch === 'L' ? '1' : ch;
    if (!PAIRING_CODE_ALPHABET.includes(c) || out.length === PAIR_CODE_LENGTH) return '';
    out += c;
  }
  return out.length === PAIR_CODE_LENGTH ? out : '';
}

/** A pairing code as people read it: `ABCDE-FGHJK`. '' when it is not one. */
export function formatPairingCode(code: string): string {
  const c = normalizePairingCode(code);
  const half = PAIR_CODE_LENGTH / 2;
  return c ? `${c.slice(0, half)}-${c.slice(half)}` : '';
}

export interface SubmitPairRequestInput {
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  remote?: string;
}

export interface PendingPairRequest extends SubmitPairRequestInput {
  id: string;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovedPairDevice {
  requestId: string;
  deviceId: string;
  pubkey: string;
  deviceName: string;
  deviceClass: DeviceClass;
  userId: string;
  approvedAt: number;
  /** How the device asked: a pending pair request or a pairing code. */
  via: 'pair_request' | 'pair_code';
}

export interface PairingSnapshot {
  rev: number;
  readOnly: boolean;
  pendingPairRequests: PendingPairRequest[];
  limits: {
    maxPendingPairRequests: number;
    pairRequestTtlMs: number;
  };
}

export const PairCodeState = {
  /** Issued, not claimed yet. */
  Waiting: 'waiting',
  /** A device presented it and waits for the Hub. */
  Claimed: 'claimed',
  Approved: 'approved',
  Rejected: 'rejected',
  Expired: 'expired',
  /** Withdrawn by the Hub. */
  Cancelled: 'cancelled',
  /** Refused after too many wrong attempts. */
  Burned: 'burned',
} as const;
export type PairCodeState = (typeof PairCodeState)[keyof typeof PairCodeState];

/** Whether a code can still change: not decided, expired or withdrawn. */
export const isLiveCode = (state: PairCodeState): boolean => state === PairCodeState.Waiting || state === PairCodeState.Claimed;

export type PairCodeTransport = 'socket' | 'wss' | 'memory';

export interface PairCodeClaim {
  pubkey: string;
  fingerprint: string;
  deviceName: string;
  transport: PairCodeTransport;
  remote?: string;
  claimedAt: number;
  /** When the claim lapses unless the Hub decides (the hub's clock). */
  decideBy: number;
}

export interface PairCode {
  id: string;
  user: string;
  deviceClass: DeviceClass;
  issuedBy: string;
  createdAt: number;
  expiresAt: number;
}

export type WaitingCode = Readonly<PairCode & { state: 'waiting'; claim?: never; deviceId?: never }>;
export type ClaimedCode = Readonly<PairCode & { state: 'claimed'; claim: PairCodeClaim; deviceId?: never }>;
export type ApprovedCode = Readonly<PairCode & { state: 'approved'; claim: PairCodeClaim; deviceId: string }>;
export type ClosedCode =
  | ApprovedCode
  | Readonly<
      PairCode &
        (
          | { state: 'rejected'; claim: PairCodeClaim; deviceId?: never }
          | { state: 'burned' | 'cancelled'; claim?: never; deviceId?: never }
          | { state: 'expired'; claim?: PairCodeClaim; deviceId?: never }
        )
    >;
export type LiveCode = WaitingCode | ClaimedCode;
export type PairCodeView = LiveCode | ClosedCode;

export function codeDeadline(code: PairCodeView): number {
  return code.state === 'claimed' ? code.claim.decideBy : code.expiresAt;
}

export interface PairCodesSnapshot {
  rev: number;
  codes: PairCodeView[];
  limits: { max: number; ttlMs: number; approvalMs?: number; lockedUntil?: number };
}

/** The secret and pairing offer are returned only once. */
export interface IssuedPairCode {
  rev: number;
  code: WaitingCode;
  secret: string;
  offer: string;
}
