// Pairing over a hublink session in the pairing-only mode
// (docs/features/46-remote-mode.md): the pair request a device the hub does
// not know sends, the hub's replies, the one-time pairing code's shape, and
// the key fingerprint both screens show so people can compare them.
//
// This codec runs in the hub, desktop shell and Mobile PWA.
//
// Framing (the legacy pair request's, unchanged): the device opens one
// `request` stream whose open payload is the request's UTF-8 JSON, with fin.
// The hub answers on that stream with whole JSON messages: zero or more
// `pending` replies while the hub decides (the stream stays open),
// then one final reply, sent with fin.
import { sha256 } from '@noble/hashes/sha2.js';
import * as z from 'zod/mini';
import { CancelCode } from '../hublink/frame';
import type { Multiplexer } from '../hublink/mux';

import { DEVICE_CLASSES, PAIR_CODE_LENGTH, PAIRING_CODE_ALPHABET, type DeviceClass } from '../../../../packages/hub-contract/src/pairing';
export {
  PAIR_CODE_LENGTH,
  PAIRING_CODE_ALPHABET,
  normalizePairingCode,
  formatPairingCode,
} from '../../../../packages/hub-contract/src/pairing';

/** Hello capability: the hub takes a pairing code in `pair_request`. */
export const PAIRING_CODE_CAPABILITY = 'pairing.code';

/** Bytes of SHA-256(pubkey) a fingerprint shows: 80 bits, 16 characters. */
const FINGERPRINT_BYTES = 10;

/** Largest pair request or reply message, in bytes. */
export const MAX_PAIR_MESSAGE_BYTES = 16 * 1024;

/** How long submitPairCode waits for the final reply by default: the hub's
 * approval window after a claim (5 minutes) and a minute's grace. */
export const DEFAULT_PAIR_SUBMIT_TIMEOUT_MS = 6 * 60_000;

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
 * legacy request the hub approves later. */
export interface PairRequestMessage {
  readonly t: typeof PAIR_REQUEST_TYPE;
  readonly deviceName: string;
  readonly deviceClass: DeviceClass;
  readonly code?: string;
  readonly remote?: string;
}

export const PairReplyStatus = {
  Pending: 'pending',
  Approved: 'approved',
} as const;

const success = { ok: z.literal(true), hubId: z.string() };
const identity = { id: z.string(), user: z.string(), deviceClass: z.enum(DEVICE_CLASSES) };
const pairReplySchema = z.union([
  z.object({ ok: z.literal(false), error: z.string(), message: z.optional(z.string()), hubId: z.optional(z.string()) }),
  z.object({ ...success, status: z.literal(PairReplyStatus.Approved), device: z.object(identity) }),
  z.object({
    ...success,
    status: z.literal(PairReplyStatus.Pending),
    request: z.object({ ...identity, decideBy: z.number() }),
  }),
  // A code-free request is queued for review and carries no status on the wire.
  z.object({
    ...success,
    status: z.optional(z.undefined()),
    request: z.object({
      id: z.string(),
      pubkey: z.string(),
      deviceName: z.string(),
      deviceClass: z.enum(DEVICE_CLASSES),
      remote: z.optional(z.string()),
      createdAt: z.number(),
      expiresAt: z.number(),
    }),
  }),
]);

export type PairReply = z.infer<typeof pairReplySchema>;
export type PairReplyError = Extract<PairReply, { ok: false }>;
export type PairReplyPending = Extract<PairReply, { status: typeof PairReplyStatus.Pending }>;
export type PairReplyApproved = Extract<PairReply, { status: typeof PairReplyStatus.Approved }>;
export type PairReplyQueued = Extract<PairReply, { ok: true; status?: undefined }>;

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
  // A Buffer from another realm fails noble's Uint8Array check. Keep its exact byte range.
  const bytes = new Uint8Array(pubkey.buffer, pubkey.byteOffset, pubkey.byteLength);
  const text = base32(sha256(bytes).subarray(0, FINGERPRINT_BYTES));
  return text.match(/.{4}/g)!.join(' ');
}

/** The wire bytes of a pair request or reply: UTF-8 JSON. */
export function encodePairMessage(msg: PairRequestMessage | PairReply): Uint8Array {
  return encoder.encode(JSON.stringify(msg));
}

export function decodePairReply(bytes: Uint8Array): PairReply | null {
  if (bytes.byteLength > MAX_PAIR_MESSAGE_BYTES) return null;
  try {
    return pairReplySchema.safeParse(JSON.parse(decoder.decode(bytes))).data ?? null;
  } catch {
    return null;
  }
}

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
    let state: 'open' | 'settled' | PairReplyPending = 'open';
    const settle = (finish: () => void) => {
      if (state === 'settled') return;
      state = 'settled';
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
      if (state === 'settled') return;
      const reply = decodePairReply(msg);
      if (!reply) {
        fail(PairStreamErrorCode.BadReply, 'the hub sent a message that is not a pair reply', true);
        return;
      }
      if (reply.ok && reply.status === PairReplyStatus.Pending) {
        state = reply;
        onPending?.(reply);
      } else settle(() => resolve(reply));
    });
    stream.onEnd(() => {
      const reply = state;
      if (typeof reply !== 'string') settle(() => resolve(reply));
      else fail(PairStreamErrorCode.NoReply, 'the hub ended the pair request without a reply', false);
    });
    stream.onCancel((code, reason) => fail(PairStreamErrorCode.Cancelled, `pair request cancelled (${code}): ${reason}`, false));
  });
}

/** A request without a code can only be queued for later approval. */
export async function submitHublinkPairRequest(
  session: Pick<Multiplexer, 'openStream'>,
  request: { deviceName: string; deviceClass?: DeviceClass; remote?: string },
  timeoutMs = 10_000,
): Promise<PairReplyQueued | PairReplyError> {
  const reply = await submitPairCode(
    session,
    { t: PAIR_REQUEST_TYPE, deviceName: request.deviceName, deviceClass: request.deviceClass ?? 'desktop', remote: request.remote },
    { timeoutMs },
  );
  if (!reply.ok || reply.status === undefined) return reply;
  throw new PairStreamError(PairStreamErrorCode.BadReply, 'unexpected code response to a pairing request');
}
