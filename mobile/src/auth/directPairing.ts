// Pairing the phone with a Hub directly, by the one-time code of a pairing
// offer over the Hub's WSS endpoint, with no cloud account
// (docs/features/46-remote-mode.md, "The mobile PWA").
//
// Flow:
//   1. The offer (`backend/shared/proto/pairing/offer.ts`, shown by the Hub
//      as a QR code and as text to copy) names the Hub, the static key the phone pins,
//      the code with its expiry and the Hub's WSS URLs.
//   2. The phone's non-extractable X25519 key of the local namespace
//      (LOCAL_ACCOUNT_ID) comes from IndexedDB, made once.
//   3. The hublink session runs over WSS with the offer's key pinned. A
//      browser checks TLS against the system's trust only: an endpoint with
//      an SPKI pin (the Hub's self-signed certificate) is of no use to it.
//   4. A `normal` session: the Hub knows the phone already. A `pairing` one:
//      the phone sends the code (`submitPairCode`) and waits while the Hub's
//      administrator compares the key fingerprints both screens show and
//      decides; a connection lost while waiting is opened again, and the
//      code sent again resumes the wait, until the Hub's deadline.
//   5. Approved: the phone reconnects, checks that the session is `normal`
//      and saves the pairing with the endpoint it reached.
//
// The key the phone pinned for a Hub is kept for good: an offer naming a
// Hub the phone is paired with under another key fails before connecting
// (and again before saving) with `hub_pubkey_mismatch`; pairing it anew
// takes removing the Hub first.

import {
  PAIRING_CODE_CAPABILITY,
  PAIR_REQUEST_TYPE,
  PairReplyStatus,
  PairStreamError,
  PairStreamErrorCode,
  PairingErrorCode,
  keyFingerprint,
  submitPairCode,
  type PairReply,
  type PairReplyApproved,
} from '../../../backend/shared/proto/hublink/pairing.ts';
import {
  PairingOfferError,
  PairingOfferErrorCode,
  parsePairingOffer,
  type PairingOffer,
} from '../../../backend/shared/proto/pairing/offer.ts';
import { LOCAL_ACCOUNT_ID, type DirectEndpointRecord, type HubPairingRecord, type MobileNamespaceStore } from '../storage/index.ts';
import { openMobileHublinkSession, type MobileHublinkSession } from '../transport/hublink.ts';
import { MobileNoiseError } from '../transport/noiseIk.ts';
import type { BrowserX25519KeyPair } from '../transport/noiseCrypto.ts';
import type { Transport } from '../transport/transport.ts';
import { connectBrowserWssTransport } from '../transport/wss.ts';
import { QrPairingError, ensureAccountDeviceKeys, parseQrPairingPayload, type QrPairingPayload } from './pairing.ts';

/** Why direct pairing failed, besides the Hub's codes (PairingErrorCode),
 * the offer's (PairingOfferErrorCode) and the handshake's
 * (MobileHandshakeErrorCode). */
export const DirectPairingErrorCode = {
  /** The offer has only endpoints with a pinned (self-signed) certificate. */
  UntrustedCertificate: 'untrusted_certificate',
  /** The offer names no WSS endpoint. */
  NoEndpoint: 'no_direct_endpoint',
  /** No endpoint of the offer answered. */
  Unreachable: 'hub_unreachable',
  Aborted: 'pairing_aborted',
  /** The Hub sent no final reply in time. */
  Timeout: 'pairing_timeout',
  /** The Hub approved, yet its next session was not a normal one. */
  NotConfirmed: 'pairing_not_confirmed',
  /** The Hub that answered is not the offer's. */
  HubMismatch: 'hub_id_mismatch',
  /** The offer's key is not the one this phone pinned for its Hub (also
   * the handshake's code for a Hub that does not prove the key). */
  HubKeyMismatch: 'hub_pubkey_mismatch',
  /** The Hub answered with something other than a pairing by code. */
  BadReply: 'bad_reply',
  /** A cloud (version 1) QR payload needs a signed-in cloud account. */
  SignInRequired: 'sign_in_required',
  /** A cloud (version 1) QR payload cannot be claimed when Cloud is not configured. */
  CloudUnavailable: 'cloud_unavailable',
  Failed: 'pairing_failed',
} as const;
export type DirectPairingErrorCode = (typeof DirectPairingErrorCode)[keyof typeof DirectPairingErrorCode];

export class DirectPairingError extends Error {
  /** A DirectPairingErrorCode, a PairingErrorCode, a PairingOfferErrorCode or a MobileHandshakeErrorCode. */
  readonly code: string;
  /** Whether reaching the Hub again may help (a lost connection, not a refusal). */
  readonly retryable: boolean;

  constructor(code: string, message: string, opts: { readonly cause?: unknown; readonly retryable?: boolean } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'DirectPairingError';
    this.code = code;
    this.retryable = opts.retryable ?? false;
  }
}

export const DirectPairingStage = {
  Connecting: 'connecting',
  /** The Hub took the code; its administrator decides by `decideBy`. */
  Waiting: 'waiting',
  Approved: 'approved',
  Rejected: 'rejected',
  Expired: 'expired',
  Error: 'error',
} as const;
export type DirectPairingStage = (typeof DirectPairingStage)[keyof typeof DirectPairingStage];

export type DirectPairingProgress =
  | { readonly stage: typeof DirectPairingStage.Connecting; readonly fingerprint: string }
  | {
      readonly stage: typeof DirectPairingStage.Waiting;
      /** This phone's key fingerprint, which the Hub's screen shows too. */
      readonly fingerprint: string;
      /** When the Hub stops waiting (the Hub's clock, epoch ms). */
      readonly decideBy: number;
      /** The offer's name of the Hub; '' when it names none. */
      readonly hubName: string;
      readonly hubId: string;
      /** The Hub's key the offer pins (base64url). */
      readonly hubPubkey: string;
    }
  | { readonly stage: typeof DirectPairingStage.Approved; readonly pairing: HubPairingRecord }
  | {
      readonly stage: typeof DirectPairingStage.Rejected | typeof DirectPairingStage.Expired | typeof DirectPairingStage.Error;
      readonly code: string;
    };

/** Opens the L0 transport to a WSS URL. */
export type ConnectWss = (url: string) => Promise<Transport>;

export interface PairWithOfferOptions {
  readonly offer: PairingOffer;
  readonly store: MobileNamespaceStore;
  readonly deviceName: string;
  /** Aborting closes the connection and rejects (`pairing_aborted`). */
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: DirectPairingProgress) => void;
  /** Default: the browser's WebSocket (connectBrowserWssTransport). */
  readonly connect?: ConnectWss;
  /** The first delay before reaching the Hub again; it doubles up to RECONNECT_MAX_DELAY_MS. */
  readonly reconnectDelayMs?: number;
  /** The wait for the Hub's final reply on one connection. Default: submitPairCode's. */
  readonly replyTimeoutMs?: number;
  readonly now?: () => number;
}

export const DEFAULT_DEVICE_NAME = 'Mobile PWA';
/** Longest device name sent (the Hub takes up to 128). */
export const MAX_DEVICE_NAME = 64;
const RECONNECT_BASE_DELAY_MS = 1_000;
export const RECONNECT_MAX_DELAY_MS = 8_000;
/** How long the phone tries to reach the Hub again after it approved. */
export const APPROVED_RECONNECT_MS = 30_000;

/** Handshake refusals reaching the Hub again does not change. */
const HUB_REFUSALS: ReadonlySet<string> = new Set(['device_revoked', 'device_unknown', 'proto_mismatch', 'api_mismatch']);

const abortError = () => new DirectPairingError(DirectPairingErrorCode.Aborted, 'pairing was cancelled');

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** p, or the abort error as soon as signal aborts; what p yields after that goes to late. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined, late: (value: T) => void): Promise<T> {
  if (!signal) return p;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) late(value);
        else resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The offer's WSS URLs a browser can use: those without an SPKI pin, whose
 * certificate the system trusts. Throws `untrusted_certificate` when every
 * endpoint is pinned, `no_direct_endpoint` when there is none. */
export function trustedWssUrls(offer: PairingOffer): string[] {
  const all = offer.wss ?? [];
  const urls = all.filter((ep) => ep.pin === undefined).map((ep) => ep.url);
  if (urls.length > 0) return urls;
  if (all.length > 0) {
    throw new DirectPairingError(
      DirectPairingErrorCode.UntrustedCertificate,
      'the Hub offers only endpoints with its self-signed certificate, which a browser cannot pin; ' +
        'it needs a certificate the phone trusts, such as a Tailscale certificate',
    );
  }
  throw new DirectPairingError(DirectPairingErrorCode.NoEndpoint, 'the pairing offer names no WSS endpoint');
}

export const PairingInputKind = {
  /** A pairing offer (version 2): paired directly with the Hub by code. */
  Offer: 'offer',
  /** The cloud QR payload (version 1): paired through the cloud account. */
  Cloud: 'cloud',
} as const;

export type PairingInput =
  | { readonly kind: typeof PairingInputKind.Offer; readonly offer: PairingOffer }
  | { readonly kind: typeof PairingInputKind.Cloud; readonly qr: QrPairingPayload };

/** What a scanned QR code or pasted text holds: a pairing offer or the
 * cloud QR payload. Throws PairingOfferError for text that is neither (or an
 * expired offer), and QrPairingError for a cloud payload the cloud flow
 * refuses (expired, a bad key). */
export function readPairingInput(text: string, now: number): PairingInput {
  try {
    return { kind: PairingInputKind.Offer, offer: parsePairingOffer(text, now) };
  } catch (err) {
    if (!(err instanceof PairingOfferError) || err.code === PairingOfferErrorCode.Expired) throw err;
    try {
      return { kind: PairingInputKind.Cloud, qr: parseQrPairingPayload(text, now) };
    } catch (v1) {
      if (v1 instanceof QrPairingError && v1.code !== 'invalid_qr' && v1.code !== 'unsupported_qr_version') throw v1;
      throw err;
    }
  }
}

interface SessionContext {
  readonly connect: ConnectWss;
  readonly signal: AbortSignal | undefined;
  readonly keyPair: BrowserX25519KeyPair;
  readonly hubKey: string;
}

interface OpenedSession {
  readonly session: MobileHublinkSession;
  readonly url: string;
}

/** A hublink session over the first of urls that answers, with the Hub's key pinned. */
async function openSession(urls: readonly string[], ctx: SessionContext): Promise<OpenedSession> {
  let last: unknown = null;
  for (const url of urls) {
    throwIfAborted(ctx.signal);
    let l0: Transport;
    try {
      l0 = await untilAborted(ctx.connect(url), ctx.signal, (late) => late.close('pairing_aborted'));
    } catch (err) {
      if (err instanceof DirectPairingError) throw err;
      last = err;
      continue;
    }
    const onAbort = () => l0.close('pairing_aborted');
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const session = await openMobileHublinkSession(l0, { staticKeyPair: ctx.keyPair, pinnedHubPubkey: ctx.hubKey });
      return { session, url };
    } catch (err) {
      throwIfAborted(ctx.signal);
      if (err instanceof MobileNoiseError && HUB_REFUSALS.has(err.code)) {
        throw new DirectPairingError(err.code, err.message, { cause: err });
      }
      last = err;
    } finally {
      ctx.signal?.removeEventListener('abort', onAbort);
    }
  }
  // A key the Hub does not prove, or a handshake cut short, keeps its own code.
  const code = last instanceof MobileNoiseError ? last.code : DirectPairingErrorCode.Unreachable;
  throw new DirectPairingError(code, `could not reach the Hub: ${messageOf(last)}`, { cause: last, retryable: true });
}

/** The stage that ends a pairing that failed with code. */
function finalStage(
  code: string,
): typeof DirectPairingStage.Rejected | typeof DirectPairingStage.Expired | typeof DirectPairingStage.Error {
  if (code === PairingErrorCode.Rejected) return DirectPairingStage.Rejected;
  if (code === PairingErrorCode.CodeExpired || code === PairingOfferErrorCode.Expired || code === DirectPairingErrorCode.Timeout) {
    return DirectPairingStage.Expired;
  }
  return DirectPairingStage.Error;
}

function toDirectPairingError(err: unknown): DirectPairingError {
  if (err instanceof DirectPairingError) return err;
  if (err instanceof PairStreamError) {
    switch (err.code) {
      case PairStreamErrorCode.Aborted:
        return abortError();
      case PairStreamErrorCode.Timeout:
        return new DirectPairingError(DirectPairingErrorCode.Timeout, err.message, { cause: err });
      case PairStreamErrorCode.BadReply:
        return new DirectPairingError(DirectPairingErrorCode.BadReply, err.message, { cause: err });
      default:
        return new DirectPairingError(DirectPairingErrorCode.Unreachable, err.message, { cause: err });
    }
  }
  if (err instanceof PairingOfferError || err instanceof MobileNoiseError) {
    return new DirectPairingError(err.code, err.message, { cause: err });
  }
  return new DirectPairingError(DirectPairingErrorCode.Failed, messageOf(err), { cause: err });
}

/** Pairs this phone with the offer's Hub by its code and saves the pairing
 * in the local namespace. Reports each stage on onProgress; a failure is
 * reported as the stage `rejected`, `expired` or `error` (an abort is not)
 * and rejects with DirectPairingError. */
export async function pairWithOffer(opts: PairWithOfferOptions): Promise<HubPairingRecord> {
  try {
    return await runPairing(opts);
  } catch (err) {
    const failure = toDirectPairingError(err);
    if (failure.code !== DirectPairingErrorCode.Aborted) opts.onProgress?.({ stage: finalStage(failure.code), code: failure.code });
    throw failure;
  }
}

async function runPairing(opts: PairWithOfferOptions): Promise<HubPairingRecord> {
  const { offer, store, signal } = opts;
  const now = opts.now ?? Date.now;
  const report = (progress: DirectPairingProgress) => opts.onProgress?.(progress);

  throwIfAborted(signal);
  if (offer.exp <= now()) throw new DirectPairingError(PairingOfferErrorCode.Expired, 'the pairing offer has expired');
  if (offer.cls !== 'mobile') {
    throw new DirectPairingError(PairingErrorCode.DeviceClassMismatch, `the code pairs a ${offer.cls} device, not a phone`);
  }
  const urls = trustedWssUrls(offer);
  await pinnedPairing(store, offer);
  throwIfAborted(signal);

  const keys = await ensureAccountDeviceKeys(store, LOCAL_ACCOUNT_ID, now());
  throwIfAborted(signal);
  const fingerprint = keyFingerprint(keys.noisePublicKeyRaw);
  const hubName = offer.name ?? '';
  const deviceName = opts.deviceName.trim().slice(0, MAX_DEVICE_NAME) || DEFAULT_DEVICE_NAME;
  const ctx: SessionContext = {
    connect: opts.connect ?? ((url) => connectBrowserWssTransport({ url })),
    signal,
    keyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
    hubKey: offer.key,
  };
  const baseDelay = opts.reconnectDelayMs ?? RECONNECT_BASE_DELAY_MS;

  // Until when a lost connection is opened again: never before the Hub took
  // the code (an unreachable Hub fails at once), until its deadline while
  // its administrator decides, a while once it approved.
  const retry = { until: null as number | null, failures: 0 };
  const backOff = async () => {
    await sleep(Math.min(baseDelay * 2 ** retry.failures, RECONNECT_MAX_DELAY_MS), signal);
    retry.failures++;
  };
  let approved: PairReplyApproved['device'] | null = null;

  report({ stage: DirectPairingStage.Connecting, fingerprint });
  for (;;) {
    let opened: OpenedSession;
    try {
      opened = await openSession(urls, ctx);
    } catch (err) {
      const again = err instanceof DirectPairingError && err.retryable && retry.until !== null && now() < retry.until;
      if (!again) throw err;
      await backOff();
      continue;
    }

    const { session, url } = opened;
    try {
      throwIfAborted(signal);
      if (session.noise.mode === 'normal') {
        // Paired: before this offer, just now, or while the phone was away.
        const pairing = await savePairing(store, offer, url, urls, deviceName, approved?.id, now());
        report({ stage: DirectPairingStage.Approved, pairing });
        return pairing;
      }
      if (approved) {
        throw new DirectPairingError(DirectPairingErrorCode.NotConfirmed, 'the Hub approved the pairing, yet does not know the phone');
      }
      if (!session.noise.caps.includes(PAIRING_CODE_CAPABILITY)) {
        throw new DirectPairingError(PairingErrorCode.CodeUnsupported, 'this Hub does not take pairing codes');
      }

      let reply: PairReply;
      try {
        reply = await submitPairCode(
          session.mux,
          { t: PAIR_REQUEST_TYPE, deviceName, deviceClass: 'mobile', code: offer.code },
          {
            signal,
            ...(opts.replyTimeoutMs !== undefined ? { timeoutMs: opts.replyTimeoutMs } : {}),
            onPending: (pending) => {
              retry.until = pending.request.decideBy;
              retry.failures = 0;
              report({
                stage: DirectPairingStage.Waiting,
                fingerprint,
                decideBy: pending.request.decideBy,
                hubName,
                hubId: offer.hub,
                hubPubkey: offer.key,
              });
            },
          },
        );
      } catch (err) {
        const dropped =
          err instanceof PairStreamError && (err.code === PairStreamErrorCode.Cancelled || err.code === PairStreamErrorCode.NoReply);
        if (dropped && retry.until !== null && now() < retry.until) {
          await backOff();
          continue;
        }
        throw err;
      }

      if (!reply.ok) throw new DirectPairingError(reply.error, reply.message ?? reply.error);
      if (reply.hubId !== offer.hub) throw new DirectPairingError(DirectPairingErrorCode.HubMismatch, 'another Hub answered the pairing');
      if (!('status' in reply) || reply.status !== PairReplyStatus.Approved) {
        throw new DirectPairingError(DirectPairingErrorCode.BadReply, 'the Hub queued a request instead of taking the code');
      }
      // The Hub ends the pairing session after its final reply; the phone's
      // next handshake opens a normal one.
      approved = reply.device;
      retry.until = now() + APPROVED_RECONNECT_MS;
      retry.failures = 0;
    } finally {
      session.close('pairing_done');
    }
  }
}

/** The phone's pairing with the offer's Hub, if any; fails
 * `hub_pubkey_mismatch` when it pinned another key for that Hub: an offer
 * (anyone's QR code) never replaces a pinned key. */
async function pinnedPairing(store: MobileNamespaceStore, offer: PairingOffer): Promise<HubPairingRecord | undefined> {
  const existing = await store.getPairing(LOCAL_ACCOUNT_ID, offer.hub);
  if (existing && existing.hubPubkey !== offer.key) {
    throw new DirectPairingError(
      DirectPairingErrorCode.HubKeyMismatch,
      'this phone is paired with that Hub under another key; remove the Hub to pair it again',
    );
  }
  return existing;
}

async function savePairing(
  store: MobileNamespaceStore,
  offer: PairingOffer,
  reached: string,
  urls: readonly string[],
  deviceName: string,
  deviceId: string | undefined,
  now: number,
): Promise<HubPairingRecord> {
  // Again: another pairing may have been saved while this one waited.
  const existing = await pinnedPairing(store, offer);
  // The endpoint that answered first, then the offer's other trusted ones.
  const ordered = [reached, ...urls.filter((u) => u !== reached)];
  return store.savePairing({
    accountId: LOCAL_ACCOUNT_ID,
    hubId: offer.hub,
    // The offer's name, else the one the Hub told before; never its id.
    hubName: offer.name ?? (existing && existing.hubName !== existing.hubId ? existing.hubName : ''),
    ...(existing?.customName ? { customName: existing.customName } : {}),
    hubPubkey: offer.key,
    deviceId: deviceId ?? existing?.deviceId ?? '',
    deviceName,
    directEndpoints: ordered.map((url, priority): DirectEndpointRecord => ({ kind: 'wss', url, priority })),
    pushRoutingId: existing?.pushRoutingId ?? null,
    pushPubkey: existing?.pushPubkey ?? null,
    pairedAt: now,
    revoked: false,
  });
}
