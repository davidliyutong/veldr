// Browsers need a system-trusted WSS certificate. A pinned Noise key
// still identifies the hub and can change only after removing the pairing.
// Approval requires reconnecting in a fresh normal session.

import { waitForResource } from '../../../backend/shared/lib/wait.ts';
import { PairingClaim, RECONNECT_MAX_DELAY_MS } from '../../../backend/shared/proto/pairing/claim.ts';
export { RECONNECT_MAX_DELAY_MS };
import {
  PAIRING_CODE_CAPABILITY,
  PAIR_REQUEST_TYPE,
  PairReplyStatus,
  PairStreamError,
  PairStreamErrorCode,
  PairingErrorCode,
  keyFingerprint,
} from '../../../backend/shared/proto/pairing/request.ts';
import {
  PairingOfferError,
  PairingOfferErrorCode,
  parsePairingOffer,
  type PairingOffer,
} from '../../../backend/shared/proto/pairing/offer.ts';
import { LOCAL_ACCOUNT_ID, type DirectEndpointRecord, type HubPairingRecord, type MobileNamespaceStore } from '../storage/index.ts';
import { MobileNoiseError, openMobileHublinkSession, type BrowserX25519KeyPair, type MobileHublinkSession } from '../transport/hublink.ts';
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
  Waiting: 'waiting',
} as const;
export type DirectPairingStage = (typeof DirectPairingStage)[keyof typeof DirectPairingStage];

export type DirectPairingProgress =
  | { readonly stage: typeof DirectPairingStage.Connecting }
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
    };

/** Opens the L0 transport to a WSS URL. */
export type ConnectWss = (url: string, signal?: AbortSignal) => Promise<Transport>;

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
/** How long the phone tries to reach the Hub again after it approved. */
export const APPROVED_RECONNECT_MS = 30_000;

/** Handshake refusals reaching the Hub again does not change. */
const HUB_REFUSALS: ReadonlySet<string> = new Set(['device_revoked', 'device_unknown', 'proto_mismatch', 'api_mismatch']);

const abortError = () => new DirectPairingError(DirectPairingErrorCode.Aborted, 'pairing was cancelled');

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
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
      const dial = () => ctx.connect(url, ctx.signal);
      l0 = ctx.signal ? await waitForResource(dial, ctx.signal, (late) => late.close('pairing_aborted')) : await dial();
    } catch (err) {
      throwIfAborted(ctx.signal);
      if (err instanceof DirectPairingError) throw err;
      last = err;
      continue;
    }
    const onAbort = () => l0.close('pairing_aborted');
    if (ctx.signal?.aborted) {
      onAbort();
      throwIfAborted(ctx.signal);
    }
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
      case PairStreamErrorCode.Cancelled:
      case PairStreamErrorCode.NoReply:
        return new DirectPairingError(DirectPairingErrorCode.Unreachable, err.message, { cause: err, retryable: true });
    }
  }
  if (err instanceof PairingOfferError || err instanceof MobileNoiseError) {
    return new DirectPairingError(err.code, err.message, { cause: err });
  }
  return new DirectPairingError(DirectPairingErrorCode.Failed, messageOf(err), { cause: err });
}

export async function pairWithOffer(opts: PairWithOfferOptions): Promise<HubPairingRecord> {
  try {
    return await runPairing(opts);
  } catch (err) {
    throw toDirectPairingError(err);
  }
}

async function runPairing(opts: PairWithOfferOptions): Promise<HubPairingRecord> {
  const { offer, store, signal } = opts;
  const now = opts.now ?? Date.now;

  throwIfAborted(signal);
  if (offer.exp <= now()) throw new DirectPairingError(PairingOfferErrorCode.Expired, 'the pairing offer has expired');
  if (offer.cls !== 'mobile') {
    throw new DirectPairingError(PairingErrorCode.DeviceClassMismatch, `the code pairs a ${offer.cls} device, not a phone`);
  }
  const urls = trustedWssUrls(offer);
  const previous = await pinnedPairing(store, offer);
  throwIfAborted(signal);

  const keys = await ensureAccountDeviceKeys(store, LOCAL_ACCOUNT_ID, now(), signal);
  throwIfAborted(signal);
  const fingerprint = keyFingerprint(keys.noisePublicKeyRaw);
  const hubName = offer.name ?? '';
  const deviceName = opts.deviceName.trim().slice(0, MAX_DEVICE_NAME) || DEFAULT_DEVICE_NAME;
  const ctx: SessionContext = {
    connect: opts.connect ?? ((url, signal) => connectBrowserWssTransport({ url, signal })),
    signal,
    keyPair: { privateKey: keys.noisePrivateKey, publicKey: keys.noisePublicKeyRaw },
    hubKey: offer.key,
  };
  const claim = new PairingClaim(now, signal, opts.reconnectDelayMs);
  opts.onProgress?.({ stage: DirectPairingStage.Connecting });
  for (;;) {
    try {
      const { session, url } = await openSession(urls, ctx);
      try {
        throwIfAborted(signal);
        if (session.noise.mode === 'normal') {
          const deviceId = claim.confirming?.deviceId;
          return await savePairing(store, offer, url, urls, deviceName, deviceId, now(), {
            previous,
            devicePublicKey: keys.noisePublicKeyB64Url,
            signal,
          });
        }
        if (claim.confirming) {
          throw new DirectPairingError(DirectPairingErrorCode.NotConfirmed, 'the Hub approved the pairing, yet does not know the phone');
        }
        if (!session.noise.caps.includes(PAIRING_CODE_CAPABILITY)) {
          throw new DirectPairingError(PairingErrorCode.CodeUnsupported, 'this Hub does not take pairing codes');
        }

        const reply = await claim.submit(
          session.mux,
          { t: PAIR_REQUEST_TYPE, deviceName, deviceClass: 'mobile', code: offer.code },
          (_, decideBy) => {
            opts.onProgress?.({
              stage: DirectPairingStage.Waiting,
              fingerprint,
              decideBy,
              hubName,
              hubId: offer.hub,
              hubPubkey: offer.key,
            });
          },
          opts.replyTimeoutMs,
        );
        if (!reply.ok) throw new DirectPairingError(reply.error, reply.message ?? reply.error);
        if (reply.hubId !== offer.hub) throw new DirectPairingError(DirectPairingErrorCode.HubMismatch, 'another Hub answered the pairing');
        if (reply.status !== PairReplyStatus.Approved) {
          throw new DirectPairingError(DirectPairingErrorCode.BadReply, 'the Hub queued a request instead of taking the code');
        }
        claim.confirm(reply, APPROVED_RECONNECT_MS);
      } finally {
        session.close('pairing_done');
      }
    } catch (err) {
      const failure = toDirectPairingError(err);
      if (failure.retryable && (await claim.retry())) continue;
      throwIfAborted(signal);
      throw failure;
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
  attempt: import('../storage/idb.ts').PairingAttempt,
): Promise<HubPairingRecord> {
  // Again: another pairing may have been saved while this one waited.
  const existing = await pinnedPairing(store, offer);
  // The endpoint that answered first, then the offer's other trusted ones.
  const ordered = [reached, ...urls.filter((u) => u !== reached)];
  return store.savePairing(
    {
      accountId: LOCAL_ACCOUNT_ID,
      hubId: offer.hub,
      // The offer's name, else the one the Hub told before; never its id.
      hubName: offer.name ?? '',
      hubPubkey: offer.key,
      deviceId: deviceId ?? existing?.deviceId ?? '',
      deviceName,
      directEndpoints: ordered.map((url, priority): DirectEndpointRecord => ({ kind: 'wss', url, priority })),
      pushRoutingId: existing?.pushRoutingId ?? null,
      pushPubkey: existing?.pushPubkey ?? null,
      pairedAt: now,
      revoked: false,
    },
    attempt,
  );
}
