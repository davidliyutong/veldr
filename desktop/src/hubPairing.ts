// Desktop offers can race pinned WSS endpoints and fall back to SSH.
// The pairing stream and its retry deadline are shared with the phone.
import { waitForResource, waitForResult } from '../../backend/shared/lib/wait';
import { PairingClaim } from '../../backend/shared/proto/pairing/claim';
import {
  openClientSession,
  type Hello,
  type HublinkSession,
  type Transport,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
import {
  keyFingerprint,
  normalizePairingCode,
  PAIRING_CODE_CAPABILITY,
  PairingErrorCode,
  PairStreamError,
  PairStreamErrorCode,
  PairReplyStatus,
  type PairReply,
} from '../../backend/shared/proto/pairing/request';
import { PairingOfferError, parsePairingOffer } from '../../backend/shared/proto/pairing/offer';
import {
  CONTRACT_LIMITS,
  HubPairStage,
  isValidHubKey,
  isValidSpkiPin,
  isValidWssHubUrl,
  type HubPairProgress,
  type KnownHubAddress,
  type PairedHubSummary,
  type PairOfferArgs,
  type PairOfferResult,
} from '@workspace/desktop-contract';
import type { StoredHubRecord } from './hubs';
import { isValidHubId } from './policy';

/** The desktop's own codes of a pairing by code that failed, beside the
 * hub's (PairingErrorCode), the handshake's and the dial's. */
export const OfferPairingErrorCode = {
  /** A bare code without the hub's public key. */
  HubKeyRequired: 'hub_key_required',
  /** Neither the offer nor the arguments say where to reach the hub. */
  SshTargetRequired: 'ssh_target_required',
  /** The hub's static key is not the one the offer or the user gave. */
  KeyMismatch: 'key_mismatch',
  /** The hub's reply names another hub, or is not a reply to a code. */
  InvalidReply: 'invalid_pair_reply',
  SaveFailed: 'save_failed',
  /** Paired already, and the hub's id could not be read. */
  AlreadyPaired: 'already_paired',
  /** The connection dropped before the hub took the code. */
  Disconnected: 'disconnected',
  /** No decision before the deadline. */
  Timeout: 'timeout',
  Cancelled: 'cancelled',
  Failed: 'failed',
} as const;

/** Handshake failures that dialing again cannot change. */
const FINAL_HANDSHAKE_CODES: ReadonlySet<string> = new Set([
  'device_unknown',
  'device_revoked',
  'proto_mismatch',
  'api_mismatch',
  'bad_hello',
  OfferPairingErrorCode.KeyMismatch,
]);

const DEFAULT_WSS_TIMEOUT_MS = 5_000;
/** A request id fit to show (HubPairProgress `requestId`). */
const REQUEST_ID_RE = new RegExp(`^[\\x21-\\x7e]{1,${CONTRACT_LIMITS.maxPairRequestIdLen}}$`);
const MAX_STDERR = CONTRACT_LIMITS.maxHubStderrLen;
const MAX_DEVICE_NAME = 128;

export interface PairDialOptions {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly onStderr: (line: string) => void;
}

export interface OfferPairingDeps {
  /** This device's static key pair, whose public key the hub pairs. */
  readonly keyPair: X25519KeyPair;
  /** The hello this device sends (its caps carry PAIRING_CODE_CAPABILITY). */
  readonly hello: Hello;
  /** The device's name when the arguments give none. */
  readonly defaultDeviceName: string;
  /** Opens a transport to an address; throws an error with a `code` (HubDialErrorCode). */
  readonly dial: (address: KnownHubAddress, opts: PairDialOptions) => Promise<Transport>;
  /** Stores the paired hub (HubsStore.upsert; an error `key_mismatch` when its id is pinned to another key). */
  readonly save: (record: StoredHubRecord) => Promise<StoredHubRecord>;
  /** Connects the stored hub for a normal session and summarizes it. */
  readonly connect: (hubId: string) => Promise<PairedHubSummary | undefined>;
  /** The hub's id over a normal session, when nothing else named it. */
  readonly lookupHubId: (session: HublinkSession) => Promise<string | undefined>;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  /** How long each of an offer's WSS endpoints gets to connect. Default 5 s. */
  readonly wssTimeoutMs?: number;
  /** The first wait for the hub's final reply. Default 6 minutes. */
  readonly submitTimeoutMs?: number;
  /** Delays between dials while waiting: from retryMinMs doubling to retryMaxMs. */
  readonly retryMinMs?: number;
  readonly retryMaxMs?: number;
}

export interface OfferPairingArgs extends PairOfferArgs {
  readonly signal?: AbortSignal;
  readonly onProgress?: (p: HubPairProgress) => void;
}

/** What pairing needs, read from the arguments. */
export interface OfferPairingPlan {
  /** The offer's hub id (a bare code learns it from the hub's reply). */
  readonly hubId?: string;
  readonly hubKey: Uint8Array;
  /** The pairing code, normalized. */
  readonly code: string;
  readonly name?: string;
  readonly wss: ReadonlyArray<Extract<KnownHubAddress, { kind: 'wss' }>>;
  readonly ssh?: Extract<KnownHubAddress, { kind: 'ssh' }>;
}

/** A failure with the code the UI says (`hubs.pairError.<code>`, `error.<code>`). */
export class OfferPairingFailure extends Error {
  readonly code: string;
  readonly stderr?: string;
  constructor(code: string, message: string = code, stderr?: string) {
    super(message);
    this.name = 'OfferPairingFailure';
    this.code = code;
    if (stderr) this.stderr = stderr;
  }
}

/** The `code` of what was thrown (PairingOfferError, HublinkHandshakeError,
 * HubDialError, PairStreamError, OfferPairingFailure, HubKeyMismatchError). */
function codeOf(err: unknown): string | undefined {
  const code = err instanceof Error ? (err as Error & { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/** A hub key from 64 hex or unpadded base64url of 32 bytes. */
export function decodeHubKey(text: string): Uint8Array {
  const t = text.trim();
  if (!isValidHubKey(t)) throw new OfferPairingFailure('invalid_pubkey', 'not a hub public key');
  const bytes = t.length === 64 ? Buffer.from(t, 'hex') : Buffer.from(t, 'base64url');
  if (bytes.byteLength !== 32) throw new OfferPairingFailure('invalid_pubkey', 'not a hub public key');
  return new Uint8Array(bytes);
}

/** Reads what pairing needs from the arguments: an offer (its hub, key,
 * code and endpoints, with the arguments filling in what its SSH target
 * lacks), or a bare code with an SSH target and the hub's key. Throws
 * OfferPairingFailure (invalid_offer, offer_expired, unsupported_offer_version,
 * device_class_mismatch, hub_key_required, ssh_target_required, invalid_pubkey). */
export function planOfferPairing(args: PairOfferArgs, now: number): OfferPairingPlan {
  const sshOf = (target: string | undefined, instance: string | undefined, binary: string | undefined) =>
    target ? { kind: 'ssh' as const, target, ...(instance ? { instance } : {}), ...(binary ? { binary } : {}) } : undefined;

  const bare = normalizePairingCode(args.offer);
  if (bare) {
    if (!args.hubKey) throw new OfferPairingFailure(OfferPairingErrorCode.HubKeyRequired, 'a pairing code needs the hub public key');
    const ssh = sshOf(args.sshTarget, args.instance, args.binary);
    if (!ssh) throw new OfferPairingFailure(OfferPairingErrorCode.SshTargetRequired, 'a pairing code needs an SSH target');
    return { hubKey: decodeHubKey(args.hubKey), code: bare, ...(args.name ? { name: args.name } : {}), wss: [], ssh };
  }

  let offer;
  try {
    offer = parsePairingOffer(args.offer, now);
  } catch (err) {
    if (err instanceof PairingOfferError) throw new OfferPairingFailure(err.code, err.message);
    throw err;
  }
  if (offer.cls !== 'desktop') throw new OfferPairingFailure(PairingErrorCode.DeviceClassMismatch, `the code pairs a ${offer.cls} device`);
  const wss = (offer.wss ?? [])
    .filter((ep) => isValidWssHubUrl(ep.url) && (ep.pin === undefined || isValidSpkiPin(ep.pin)))
    .map((ep) => ({ kind: 'wss' as const, url: ep.url, ...(ep.pin ? { spkiPin: ep.pin } : {}) }));
  const offerTarget = offer.ssh?.host ? (offer.ssh.user ? `${offer.ssh.user}@${offer.ssh.host}` : offer.ssh.host) : undefined;
  const ssh = sshOf(args.sshTarget ?? offerTarget, args.instance ?? offer.ssh?.instance, args.binary ?? offer.ssh?.bin);
  if (wss.length === 0 && !ssh) {
    throw new OfferPairingFailure(OfferPairingErrorCode.SshTargetRequired, 'the offer names no way to reach the hub');
  }
  const name = args.name ?? offer.name;
  return {
    hubId: offer.hub,
    hubKey: new Uint8Array(Buffer.from(offer.key, 'base64url')),
    code: offer.code,
    ...(name ? { name } : {}),
    wss,
    ...(ssh ? { ssh } : {}),
  };
}

async function dialOffer(plan: OfferPairingPlan, deps: OfferPairingDeps, signal: AbortSignal, onStderr: (line: string) => void) {
  const dial = (address: KnownHubAddress, stop: AbortSignal) => {
    const timeoutMs = address.kind === 'wss' ? (deps.wssTimeoutMs ?? DEFAULT_WSS_TIMEOUT_MS) : (deps.handshakeTimeoutMs ?? 15_000);
    return waitForResource(
      () => deps.dial(address, { signal: stop, timeoutMs, onStderr }),
      stop,
      (late) => late.close('superseded'),
    );
  };

  let certificateError: unknown;
  if (plan.wss.length) {
    const owners = plan.wss.map(() => new AbortController());
    try {
      return await Promise.any(
        plan.wss.map(async (address, index) => {
          const stop = AbortSignal.any([signal, owners[index].signal]);
          const transport = await dial(address, stop);
          // Several dials may already have resolved before the first continuation runs.
          if (stop.aborted) {
            transport.close('superseded');
            stop.throwIfAborted();
          }
          for (const owner of owners) if (owner !== owners[index]) owner.abort();
          return { address, transport };
        }),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AggregateError)) throw error;
      certificateError = error.errors.find((e) => codeOf(e)?.startsWith('tls_'));
      if (!plan.ssh) throw certificateError ?? error.errors[0];
    }
  }
  if (!plan.ssh) throw new OfferPairingFailure(OfferPairingErrorCode.SshTargetRequired, 'no way to reach the hub');
  try {
    return { address: plan.ssh, transport: await dial(plan.ssh, signal) };
  } catch (error) {
    // A certificate that failed its check says more than SSH's failure.
    throw certificateError ?? error;
  }
}

/** Run the Noise IK handshake with the offer's key pinned. */
async function openPairingSession(
  plan: OfferPairingPlan,
  deps: OfferPairingDeps,
  signal: AbortSignal,
  onStderr: (line: string) => void,
): Promise<{ session: HublinkSession; address: KnownHubAddress }> {
  const { transport, address } = await dialOffer(plan, deps, signal, onStderr);
  let session: HublinkSession;
  try {
    session = await waitForResource(
      () =>
        openClientSession(transport, {
          hello: deps.hello,
          staticKeyPair: deps.keyPair,
          serverStaticPubKey: plan.hubKey,
          handshakeTimeoutMs: deps.handshakeTimeoutMs,
        }),
      signal,
      (late) => late.close('cancelled'),
    );
  } catch (err) {
    transport.close(signal.aborted ? 'cancelled' : 'pairing handshake failed');
    throw err;
  }
  // Noise IK already proved the key; compare it again before trusting the session.
  const peer = session.peerStaticPubKey;
  if (!peer || Buffer.compare(Buffer.from(peer), Buffer.from(plan.hubKey)) !== 0) {
    session.close(OfferPairingErrorCode.KeyMismatch);
    throw new OfferPairingFailure(OfferPairingErrorCode.KeyMismatch, 'the hub presented another static key');
  }
  return { session, address };
}

/** The hub's display name here: the given one, the offer's, else where it is. */
function displayNameOf(plan: OfferPairingPlan, args: PairOfferArgs, address: KnownHubAddress): string {
  const where = address.kind === 'ssh' ? address.target : address.kind === 'wss' ? new URL(address.url).hostname : 'Hub';
  return (args.name || plan.name || where).trim().slice(0, CONTRACT_LIMITS.maxHubNameLen);
}

/** Pairs this device with a hub by a one-time code (the module's comment),
 * reporting progress through args.onProgress; resolves with the stored hub,
 * or the failure's code. Aborting args.signal cancels the wait (`cancelled`). */
export async function runOfferPairing(args: OfferPairingArgs, deps: OfferPairingDeps): Promise<PairOfferResult> {
  const now = deps.now ?? Date.now;
  const signal = args.signal ?? new AbortController().signal;
  const fingerprint = keyFingerprint(deps.keyPair.publicKey);
  const report = (p: HubPairProgress) => args.onProgress?.(p);
  let stderr = '';
  const onStderr = (line: string) => {
    stderr = (stderr ? `${stderr}\n${line}` : line).slice(-MAX_STDERR);
  };

  const finish = (stage: HubPairStage, code: string, message?: string, withStderr = false): PairOfferResult => {
    report({ stage, error: code, ...(claim.waiting ? { hubId: claim.waiting.hubId } : {}) });
    return { ok: false, error: code, ...(message ? { message } : {}), ...(withStderr && stderr ? { stderr } : {}) };
  };
  const cancelled = () => {
    report({ stage: HubPairStage.Cancelled });
    return { ok: false, error: OfferPairingErrorCode.Cancelled } as const;
  };
  const failed = (err: unknown): PairOfferResult => {
    const code = codeOf(err) ?? OfferPairingErrorCode.Failed;
    const message = err instanceof Error ? err.message : String(err);
    return finish(HubPairStage.Error, code, message, true);
  };

  const claim = new PairingClaim(now, signal, deps.retryMinMs, deps.retryMaxMs);

  let plan: OfferPairingPlan;
  try {
    plan = planOfferPairing(args, now());
  } catch (err) {
    return codeOf(err) === 'offer_expired' ? finish(HubPairStage.Expired, 'offer_expired') : failed(err);
  }
  const deviceName = (args.deviceName || deps.defaultDeviceName || 'Desktop').trim().slice(0, MAX_DEVICE_NAME);
  report({ stage: HubPairStage.Connecting, fingerprint, ...(plan.hubId ? { hubId: plan.hubId } : {}) });

  /** Stores the paired hub and connects it for a normal session. */
  const complete = async (hubId: string, address: KnownHubAddress, deviceId?: string): Promise<PairOfferResult> => {
    if (signal.aborted) return cancelled();
    if (!isValidHubId(hubId) || (plan.hubId && hubId !== plan.hubId) || (claim.waiting && hubId !== claim.waiting.hubId)) {
      return finish(HubPairStage.Error, OfferPairingErrorCode.InvalidReply, `the hub's id ${hubId} is not the one expected`);
    }
    try {
      await deps.save({
        id: hubId,
        name: displayNameOf(plan, args, address),
        address,
        pubkey: Buffer.from(plan.hubKey).toString('hex'),
        notifications: true,
        ...(deviceId ? { deviceId } : {}),
      });
    } catch (err) {
      if (signal.aborted) return cancelled();
      const code = codeOf(err) === OfferPairingErrorCode.KeyMismatch ? OfferPairingErrorCode.KeyMismatch : OfferPairingErrorCode.SaveFailed;
      return finish(HubPairStage.Error, code, err instanceof Error ? err.message : String(err));
    }
    if (signal.aborted) return cancelled();
    let hub: PairedHubSummary | undefined;
    try {
      hub = await waitForResult(deps.connect(hubId), signal);
    } catch (err) {
      return signal.aborted ? cancelled() : failed(err);
    }
    if (signal.aborted) return cancelled();
    if (!hub) return finish(HubPairStage.Error, OfferPairingErrorCode.SaveFailed, 'the paired hub is gone');
    report({ stage: HubPairStage.Approved, hubId });
    return { ok: true, status: 'paired', hub };
  };

  for (;;) {
    if (signal.aborted) return cancelled();
    let opened: { session: HublinkSession; address: KnownHubAddress };
    try {
      opened = await openPairingSession(plan, deps, signal, onStderr);
    } catch (err) {
      if (signal.aborted) return cancelled();
      if (!FINAL_HANDSHAKE_CODES.has(codeOf(err) ?? '') && (await claim.retry())) continue;
      if (signal.aborted) return cancelled();
      if (claim.waiting && now() >= claim.waiting.until) return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
      return failed(err);
    }
    const { session, address } = opened;
    if (signal.aborted) {
      session.close('cancelled');
      return cancelled();
    }

    // A normal session: the key is paired already (or was approved while
    // this device was reconnecting).
    if (session.mode === 'normal') {
      let hubId: string | undefined;
      try {
        hubId = claim.waiting?.hubId ?? plan.hubId ?? (await waitForResult(deps.lookupHubId(session), signal));
      } catch (err) {
        return signal.aborted ? cancelled() : failed(err);
      } finally {
        session.close('pairing done');
      }
      if (signal.aborted) return cancelled();
      if (!hubId) return finish(HubPairStage.Error, OfferPairingErrorCode.AlreadyPaired);
      return await complete(hubId, address);
    }

    if (!session.caps.includes(PAIRING_CODE_CAPABILITY)) {
      session.close('pairing_code_unsupported');
      return finish(HubPairStage.Error, PairingErrorCode.CodeUnsupported);
    }

    let reply: PairReply;
    try {
      reply = await claim.submit(
        session,
        { t: 'pair_request', deviceName, deviceClass: 'desktop', code: plan.code },
        (p, decideBy) => {
          report({
            stage: HubPairStage.Waiting,
            ...(isValidHubId(p.hubId) ? { hubId: p.hubId } : {}),
            ...(decideBy > 0 ? { decideBy } : {}),
            fingerprint,
            ...(REQUEST_ID_RE.test(p.request.id) ? { requestId: p.request.id } : {}),
          });
        },
        deps.submitTimeoutMs,
      );
    } catch (err) {
      session.close('pairing ended');
      if (signal.aborted || codeOf(err) === PairStreamErrorCode.Aborted) return cancelled();
      if (codeOf(err) === PairStreamErrorCode.Timeout) return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
      // The stream or the transport dropped: dial again while the hub owner decides.
      if (await claim.retry()) continue;
      if (signal.aborted) return cancelled();
      if (claim.waiting) return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
      const code =
        err instanceof PairStreamError && err.code === PairStreamErrorCode.BadReply
          ? OfferPairingErrorCode.InvalidReply
          : OfferPairingErrorCode.Disconnected;
      return finish(HubPairStage.Error, code, err instanceof Error ? err.message : String(err));
    }
    session.close('pairing done');
    if (signal.aborted) return cancelled();

    if (!reply.ok) {
      if (reply.error === PairingErrorCode.Rejected) return finish(HubPairStage.Rejected, reply.error, reply.message);
      if (reply.error === PairingErrorCode.CodeExpired) return finish(HubPairStage.Expired, reply.error, reply.message);
      return finish(HubPairStage.Error, reply.error, reply.message);
    }
    if (reply.status === PairReplyStatus.Approved) return await complete(reply.hubId, address, reply.device.id);
    // A queued request without a code's answer: the hub ignored the code.
    return finish(HubPairStage.Error, PairingErrorCode.CodeUnsupported);
  }
}
