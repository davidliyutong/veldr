// Pairing over a hublink session in the pairing-only mode
// (docs/features/46-remote-mode.md): the pair request a device the hub does
// not know sends, the hub's replies, the one-time pairing code's shape, and
// the key fingerprint both screens show so people can compare them.
//
// L1+: depends only on the multiplexer's types and uses no Node API beyond
// TextEncoder/TextDecoder, so the hub (Bun), the desktop app (Electron's
// Node) and the mobile PWA's browser bundle run the same code.
//
// Framing (the legacy pair request's, unchanged): the device opens one
// `request` stream whose open payload is the request's UTF-8 JSON, with fin.
// The hub answers on that stream with whole JSON messages: zero or more
// `pending` replies while an administrator decides (the stream stays open),
// then one final reply, sent with fin.
import { CancelCode } from './frame';
import type { Multiplexer } from './mux';

/** Hello capability: the hub takes a pairing code in `pair_request`. */
export const PAIRING_CODE_CAPABILITY = 'pairing.code';

/** Characters in a pairing code, without separators. */
export const PAIR_CODE_LENGTH = 10;
/** Crockford's base32: digits and letters without I, L, O and U. */
export const PAIRING_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Bytes of SHA-256(pubkey) a fingerprint shows: 80 bits, 16 characters. */
export const FINGERPRINT_BYTES = 10;

/** Largest pair request or reply message, in bytes. */
export const MAX_PAIR_MESSAGE_BYTES = 16 * 1024;

/** How long submitPairCode waits for the final reply by default: the hub's
 * approval window after a claim (5 minutes) and a minute's grace. */
export const DEFAULT_PAIR_SUBMIT_TIMEOUT_MS = 6 * 60_000;

export const PAIR_DEVICE_CLASSES = ['desktop', 'mobile'] as const;
export type PairDeviceClass = (typeof PAIR_DEVICE_CLASSES)[number];

/** The codes of a refused pair request (`{ok: false, error}`), besides the
 * hub's general ones (pair_requests_full, invalid, handshake_failed). */
export const PairingErrorCode = {
  CodeInvalid: 'pairing_code_invalid',
  CodeExpired: 'pairing_code_expired',
  CodeAttempts: 'pairing_code_attempts',
  CodeDisabled: 'pairing_code_disabled',
  CodeRequired: 'pairing_code_required',
  RequestsDisabled: 'pair_requests_disabled',
  CodesFull: 'pairing_codes_full',
  CodeNotClaimed: 'pairing_code_not_claimed',
  Rejected: 'pairing_rejected',
  DeviceClassMismatch: 'device_class_mismatch',
  RemoteNotPublished: 'remote_not_published',
  CodeUnsupported: 'pairing_code_unsupported',
} as const;
export type PairingErrorCode = (typeof PairingErrorCode)[keyof typeof PairingErrorCode];

export const PAIR_REQUEST_TYPE = 'pair_request';

/** What a device in the pairing-only mode sends. Without `code` it is the
 * legacy request an administrator approves later. */
export interface PairRequestMessage {
  readonly t: typeof PAIR_REQUEST_TYPE;
  readonly deviceName: string;
  readonly deviceClass: PairDeviceClass;
  readonly code?: string;
}

export const PairReplyStatus = {
  Pending: 'pending',
  Approved: 'approved',
} as const;

/** The legacy reply: the request waits for an administrator (24 hours). */
export interface PairReplyQueued {
  readonly ok: true;
  readonly hubId: string;
  readonly request: {
    readonly id: string;
    readonly pubkey: string;
    readonly deviceName: string;
    readonly deviceClass: PairDeviceClass;
    readonly remote?: string;
    readonly createdAt: number;
    readonly expiresAt: number;
  };
}

/** The code was accepted; the hub's administrator decides by `decideBy`
 * (the hub's clock, epoch ms). More replies follow on the stream. */
export interface PairReplyPending {
  readonly ok: true;
  readonly status: typeof PairReplyStatus.Pending;
  readonly hubId: string;
  readonly request: { readonly id: string; readonly user: string; readonly deviceClass: PairDeviceClass; readonly decideBy: number };
}

/** The device is paired; its next handshake opens a normal session. */
export interface PairReplyApproved {
  readonly ok: true;
  readonly status: typeof PairReplyStatus.Approved;
  readonly hubId: string;
  readonly device: { readonly id: string; readonly user: string; readonly deviceClass: PairDeviceClass };
}

export interface PairReplyError {
  readonly ok: false;
  readonly error: string;
  readonly message?: string;
}

export type PairReply = PairReplyQueued | PairReplyPending | PairReplyApproved | PairReplyError;

/** Why submitPairCode rejected instead of resolving with a reply. */
export const PairStreamErrorCode = {
  Timeout: 'timeout',
  Aborted: 'aborted',
  Cancelled: 'cancelled',
  NoReply: 'no_reply',
  BadReply: 'bad_reply',
} as const;
export type PairStreamErrorCode = (typeof PairStreamErrorCode)[keyof typeof PairStreamErrorCode];

export class PairStreamError extends Error {
  readonly code: PairStreamErrorCode;
  constructor(code: PairStreamErrorCode, message: string) {
    super(message);
    this.name = 'PairStreamError';
    this.code = code;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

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

/** A pairing code from PAIR_CODE_LENGTH random bytes (the hub's CSPRNG):
 * each byte's low 5 bits pick a character, so every code is equally likely. */
export function pairingCodeFromBytes(random: Uint8Array): string {
  if (random.byteLength !== PAIR_CODE_LENGTH) throw new RangeError(`need ${PAIR_CODE_LENGTH} random bytes`);
  let out = '';
  for (const b of random) out += PAIRING_CODE_ALPHABET[b & 31];
  return out;
}

function base32(bytes: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += PAIRING_CODE_ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += PAIRING_CODE_ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** A static key's fingerprint, which the hub and the device both show:
 * Crockford base32 of the first FINGERPRINT_BYTES of SHA-256(pubkey), in
 * four groups of four separated by spaces (`7K3M 9QX2 …`). */
export function keyFingerprint(pubkey: Uint8Array): string {
  const text = base32(sha256(pubkey).subarray(0, FINGERPRINT_BYTES));
  return text.match(/.{4}/g)!.join(' ');
}

// SHA-256 (FIPS 180-4) in plain TypeScript: crypto.ts needs node:crypto and
// WebCrypto's digest is asynchronous, while a fingerprint is shown at once.
const K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** SHA-256 of data. */
export function sha256(data: Uint8Array): Uint8Array {
  const len = data.byteLength;
  const padded = new Uint8Array(Math.ceil((len + 9) / 64) * 64);
  padded.set(data);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.byteLength - 8, Math.floor(len / 0x20000000));
  view.setUint32(padded.byteLength - 4, (len * 8) >>> 0);

  const h = Uint32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.byteLength; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      w[i] = w[i - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10));
    }
    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    // Uint32Array stores each sum modulo 2^32.
    const round = [a, b, c, d, e, f, g, hh];
    for (let i = 0; i < 8; i++) h[i] = h[i]! + round[i]!;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i]!);
  return out;
}

/** The wire bytes of a pair request or reply: UTF-8 JSON. */
export function encodePairMessage(msg: PairRequestMessage | PairReply): Uint8Array {
  return encoder.encode(JSON.stringify(msg));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A reply from its wire bytes, or null when it is not one. */
export function decodePairReply(bytes: Uint8Array): PairReply | null {
  if (bytes.byteLength > MAX_PAIR_MESSAGE_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!isRecord(v)) return null;
  if (v.ok === false) return typeof v.error === 'string' ? (v as unknown as PairReplyError) : null;
  if (v.ok !== true || typeof v.hubId !== 'string') return null;
  const ok =
    v.status === PairReplyStatus.Pending
      ? isRecord(v.request) && typeof v.request.id === 'string' && typeof v.request.decideBy === 'number'
      : v.status === PairReplyStatus.Approved
        ? isRecord(v.device) && typeof v.device.id === 'string'
        : v.status === undefined && isRecord(v.request) && typeof v.request.id === 'string';
  return ok ? (v as unknown as PairReply) : null;
}

export const isPendingPairReply = (r: PairReply): r is PairReplyPending => r.ok && 'status' in r && r.status === PairReplyStatus.Pending;

export interface SubmitPairCodeOptions {
  /** Called on each `pending` reply; the wait goes on. */
  readonly onPending?: (reply: PairReplyPending) => void;
  /** Aborting cancels the stream and rejects (`aborted`). */
  readonly signal?: AbortSignal;
  /** The whole wait for the final reply. Default: DEFAULT_PAIR_SUBMIT_TIMEOUT_MS. */
  readonly timeoutMs?: number;
}

/** Sends a pair request (with or without a code) on one request stream of
 * a pairing-only session and resolves with the hub's final reply, or with
 * the last reply when the hub ends the stream after `pending` ones. Rejects
 * with PairStreamError on abort, timeout, a cancelled stream, or a stream
 * that ends without any reply. Takes the desktop's HublinkSession or the
 * mobile session's Multiplexer. */
export async function submitPairCode(
  mux: Pick<Multiplexer, 'openStream'>,
  req: PairRequestMessage,
  opts: SubmitPairCodeOptions = {},
): Promise<PairReply> {
  const { onPending, signal, timeoutMs = DEFAULT_PAIR_SUBMIT_TIMEOUT_MS } = opts;
  if (signal?.aborted) throw new PairStreamError(PairStreamErrorCode.Aborted, 'pair request aborted');
  const stream = mux.openStream({ kind: 'request', payload: encodePairMessage(req), fin: true });
  return await new Promise<PairReply>((resolve, reject) => {
    let settled = false;
    let last: PairReply | undefined;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const fail = (code: PairStreamErrorCode, message: string, cancel: boolean) =>
      settle(() => {
        if (cancel) stream.cancel(CancelCode.CANCELLED, code);
        reject(new PairStreamError(code, message));
      });
    const onAbort = () => fail(PairStreamErrorCode.Aborted, 'pair request aborted', true);
    const timer = setTimeout(() => fail(PairStreamErrorCode.Timeout, `no final pair reply within ${timeoutMs}ms`, true), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    stream.onMessage((msg) => {
      if (settled) return;
      const reply = decodePairReply(msg);
      if (!reply) {
        fail(PairStreamErrorCode.BadReply, 'the hub sent a message that is not a pair reply', true);
        return;
      }
      last = reply;
      if (isPendingPairReply(reply)) onPending?.(reply);
      else settle(() => resolve(reply));
    });
    stream.onEnd(() => {
      const reply = last;
      if (reply) settle(() => resolve(reply));
      else fail(PairStreamErrorCode.NoReply, 'the hub ended the pair request without a reply', false);
    });
    stream.onCancel((code, reason) => fail(PairStreamErrorCode.Cancelled, `pair request cancelled (${code}): ${reason}`, false));
  });
}
