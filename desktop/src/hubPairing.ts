// Pairing the desktop app with a hub by a one-time code
// (docs/features/46-remote-mode.md, "Desktop client"). The administrator
// shows a pairing offer (backend/shared/proto/pairing/offer.ts) as a QR code
// and as text to copy; its text names the hub's id and static key, the code,
// and where to reach the hub. Without an offer, a bare code with an SSH target and the
// hub's key does: Noise IK needs the hub's key before its first message.
//
// The flow: reach the hub (the offer's WSS endpoints raced, each pinned to
// its certificate when the offer pins it; else SSH running `<slug> dial`),
// run the Noise IK handshake with the hub's key pinned, and in the
// pairing-only mode send the code (submitPairCode). The hub answers
// `pending` while an administrator compares this device's key fingerprint
// with the one on their screen, then approves or rejects. A transport that
// drops while waiting is dialed again until the decision's deadline: the hub
// resumes the same claim for the same key. Once approved the hub is stored
// in hubs.json (its address, key and id) and connected for a normal session.
// A handshake that opens a normal session means this device is paired
// already: the hub is stored and connected the same way.
//
// The manager (hubs.ts RemoteHubManager.pairOffer) supplies the dialing,
// storing and connecting; this module imports only types from it.
import {
  keyFingerprint,
  normalizePairingCode,
  openClientSession,
  PAIRING_CODE_CAPABILITY,
  PairingErrorCode,
  PairStreamError,
  PairStreamErrorCode,
  PairReplyStatus,
  submitPairCode,
  type Hello,
  type HublinkSession,
  type PairReply,
  type PairReplyPending,
  type Transport,
  type X25519KeyPair,
} from '../../backend/shared/proto/hublink/index';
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
} from '../../web/src/host/contract';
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
/** The final reply's wait: the hub's approval window after a claim (5 minutes) and a minute's grace. */
const DEFAULT_SUBMIT_TIMEOUT_MS = 6 * 60_000;
const SUBMIT_GRACE_MS = 60_000;
const DEFAULT_RETRY_MIN_MS = 1_000;
const DEFAULT_RETRY_MAX_MS = 8_000;
/** The longest a decision may take from a pending reply on (the hub's window is 5 minutes). */
const MAX_DECIDE_MS = 15 * 60_000;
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

/** Resolves after ms, or false at once when signal aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The first of the endpoints to connect, the others given up. Rejects with
 * the most telling failure: a certificate's before a plain dial's. */
async function raceWss(
  endpoints: OfferPairingPlan['wss'],
  deps: OfferPairingDeps,
  signal: AbortSignal,
  onStderr: (line: string) => void,
): Promise<{ transport: Transport; address: KnownHubAddress }> {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await new Promise((resolve, reject) => {
      let left = endpoints.length;
      let won = false;
      const errors: unknown[] = [];
      for (const address of endpoints) {
        deps.dial(address, { signal: ctrl.signal, timeoutMs: deps.wssTimeoutMs ?? DEFAULT_WSS_TIMEOUT_MS, onStderr }).then(
          (transport) => {
            if (won || signal.aborted) {
              transport.close('superseded');
              return;
            }
            won = true;
            ctrl.abort();
            resolve({ transport, address });
          },
          (err: unknown) => {
            errors.push(err);
            if (--left === 0 && !won) reject(errors.find((e) => codeOf(e)?.startsWith('tls_')) ?? errors[0]);
          },
        );
      }
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** Reaches the hub (its WSS endpoints first, then SSH) and runs the Noise IK
 * handshake with its key pinned. */
async function openPairingSession(
  plan: OfferPairingPlan,
  deps: OfferPairingDeps,
  signal: AbortSignal,
  onStderr: (line: string) => void,
): Promise<{ session: HublinkSession; address: KnownHubAddress }> {
  let picked: { transport: Transport; address: KnownHubAddress } | undefined;
  let wssError: unknown;
  if (plan.wss.length > 0) {
    try {
      picked = await raceWss(plan.wss, deps, signal, onStderr);
    } catch (err) {
      if (!plan.ssh || signal.aborted) throw err;
      wssError = err;
    }
  }
  if (!picked && plan.ssh) {
    try {
      picked = {
        transport: await deps.dial(plan.ssh, { signal, timeoutMs: deps.handshakeTimeoutMs ?? 15_000, onStderr }),
        address: plan.ssh,
      };
    } catch (err) {
      // A certificate that failed its check says more than SSH's failure.
      throw codeOf(wssError)?.startsWith('tls_') ? wssError : err;
    }
  }
  if (!picked) throw new OfferPairingFailure(OfferPairingErrorCode.SshTargetRequired, 'no way to reach the hub');

  const { transport, address } = picked;
  const onAbort = () => transport.close('cancelled');
  signal.addEventListener('abort', onAbort, { once: true });
  let session: HublinkSession;
  try {
    session = await openClientSession(transport, {
      hello: deps.hello,
      staticKeyPair: deps.keyPair,
      serverStaticPubKey: plan.hubKey,
      handshakeTimeoutMs: deps.handshakeTimeoutMs,
    });
  } catch (err) {
    transport.close('pairing handshake failed');
    throw err;
  } finally {
    signal.removeEventListener('abort', onAbort);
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
    report({ stage, error: code, ...(waiting ? { hubId: waiting.hubId } : {}) });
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

  let waiting: { hubId: string; requestId: string; decideBy: number } | undefined;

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
    if (!isValidHubId(hubId) || (plan.hubId && hubId !== plan.hubId) || (waiting && hubId !== waiting.hubId)) {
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
      const code = codeOf(err) === OfferPairingErrorCode.KeyMismatch ? OfferPairingErrorCode.KeyMismatch : OfferPairingErrorCode.SaveFailed;
      return finish(HubPairStage.Error, code, err instanceof Error ? err.message : String(err));
    }
    const hub = await deps.connect(hubId);
    if (!hub) return finish(HubPairStage.Error, OfferPairingErrorCode.SaveFailed, 'the paired hub is gone');
    report({ stage: HubPairStage.Approved, hubId });
    return { ok: true, status: 'paired', hub };
  };

  let delay = deps.retryMinMs ?? DEFAULT_RETRY_MIN_MS;
  /** Waits before dialing again while the administrator still decides; false when the wait is over. */
  const retryWait = async (): Promise<boolean> => {
    if (!waiting || now() >= waiting.decideBy) return false;
    const ms = Math.min(delay, Math.max(0, waiting.decideBy - now()));
    delay = Math.min(delay * 2, deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
    return await sleep(ms, signal);
  };

  for (;;) {
    if (signal.aborted) return cancelled();
    let opened: { session: HublinkSession; address: KnownHubAddress };
    try {
      opened = await openPairingSession(plan, deps, signal, onStderr);
    } catch (err) {
      if (signal.aborted) return cancelled();
      if (!FINAL_HANDSHAKE_CODES.has(codeOf(err) ?? '') && (await retryWait())) continue;
      if (signal.aborted) return cancelled();
      if (waiting && now() >= waiting.decideBy) return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
      return failed(err);
    }
    const { session, address } = opened;

    // A normal session: the key is paired already (or was approved while
    // this device was reconnecting).
    if (session.mode === 'normal') {
      const hubId = waiting?.hubId ?? plan.hubId ?? (await deps.lookupHubId(session));
      session.close('pairing done');
      if (!hubId) return finish(HubPairStage.Error, OfferPairingErrorCode.AlreadyPaired);
      return await complete(hubId, address);
    }

    if (!session.caps.includes(PAIRING_CODE_CAPABILITY)) {
      session.close('pairing_code_unsupported');
      return finish(HubPairStage.Error, PairingErrorCode.CodeUnsupported);
    }

    let reply: PairReply;
    try {
      reply = await submitPairCode(
        session,
        { t: 'pair_request', deviceName, deviceClass: 'desktop', code: plan.code },
        {
          signal,
          timeoutMs: waiting
            ? Math.max(1_000, waiting.decideBy - now() + SUBMIT_GRACE_MS)
            : (deps.submitTimeoutMs ?? DEFAULT_SUBMIT_TIMEOUT_MS),
          onPending: (p: PairReplyPending) => {
            // The hub's deadline bounds the retries: never past MAX_DECIDE_MS from now.
            const decideBy = Math.round(Math.min(p.request.decideBy, now() + MAX_DECIDE_MS));
            waiting = { hubId: p.hubId, requestId: p.request.id, decideBy };
            delay = deps.retryMinMs ?? DEFAULT_RETRY_MIN_MS;
            report({
              stage: HubPairStage.Waiting,
              ...(isValidHubId(p.hubId) ? { hubId: p.hubId } : {}),
              ...(decideBy > 0 ? { decideBy } : {}),
              fingerprint,
              ...(REQUEST_ID_RE.test(p.request.id) ? { requestId: p.request.id } : {}),
            });
          },
        },
      );
    } catch (err) {
      session.close('pairing ended');
      if (signal.aborted || codeOf(err) === PairStreamErrorCode.Aborted) return cancelled();
      if (codeOf(err) === PairStreamErrorCode.Timeout) return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
      // The stream or the transport dropped: dial again while the administrator decides.
      if (await retryWait()) continue;
      if (signal.aborted) return cancelled();
      if (waiting) return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
      const code =
        err instanceof PairStreamError && err.code === PairStreamErrorCode.BadReply
          ? OfferPairingErrorCode.InvalidReply
          : OfferPairingErrorCode.Disconnected;
      return finish(HubPairStage.Error, code, err instanceof Error ? err.message : String(err));
    }
    session.close('pairing done');

    if (!reply.ok) {
      if (reply.error === PairingErrorCode.Rejected) return finish(HubPairStage.Rejected, reply.error, reply.message);
      if (reply.error === PairingErrorCode.CodeExpired) return finish(HubPairStage.Expired, reply.error, reply.message);
      return finish(HubPairStage.Error, reply.error, reply.message);
    }
    if ('status' in reply && reply.status === PairReplyStatus.Approved) return await complete(reply.hubId, address, reply.device.id);
    if ('status' in reply && reply.status === PairReplyStatus.Pending) {
      // The hub ended the stream after pending replies: ask again.
      if (await retryWait()) continue;
      if (signal.aborted) return cancelled();
      return finish(HubPairStage.Expired, OfferPairingErrorCode.Timeout);
    }
    // A queued request without a code's answer: the hub ignored the code.
    return finish(HubPairStage.Error, PairingErrorCode.CodeUnsupported);
  }
}
