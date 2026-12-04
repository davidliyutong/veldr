// Remote Hub SSH and one-time offer pairing IPC contract definitions.

import { decodePairedHubSummary, isValidHubBinary, isValidHubKey, type PairedHubSummary } from './hubs';
import {
  ALL_MODES,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  HUB_ID_RE,
  INSTANCE_RE,
  isPlainObject,
  MAIN_ONLY,
  ok,
  optionalText,
  voidSchema,
  type DecodeResult,
  type EndpointSpec,
  type Schema,
} from './schema';

/** Parameters for pairing a remote Hub over SSH (or submitting a P6 dial-only pair request). */
export interface PairSshArgs {
  target: string;
  instance?: string;
  name?: string;
  deviceName?: string;
  /** Optional pinned backend static X25519 pubkey (64-char hex) for P6 restricted-SSH dial-only pairing requests. */
  serverPubkey?: string;
  /** Absolute path of the remote hub's executable (KnownHubAddress `binary`). */
  binary?: string;
}

/** Result of an SSH pairing attempt. */
export type PairSshResult =
  | { ok: true; status: 'paired'; hub: PairedHubSummary }
  | { ok: true; status: 'pending_approval'; hubId: string; requestId: string; expiresAt: number }
  | { ok: false; error: string; message?: string; stderr?: string };

/** Parameters for pairing with a hub by a one-time pairing code
 * (docs/features/46-remote-mode.md): the pairing offer an administrator
 * shows as a link or QR code, or a bare code with an SSH target and the
 * hub's public key (Noise IK needs the hub's key before the first byte). */
export interface PairOfferArgs {
  /** The offer's text (`<slug>-pair:<payload>`, its JSON, the bare payload or
   * a URL carrying it), or a bare pairing code. */
  offer: string;
  /** This device's name the administrator sees (default: the computer's name). */
  deviceName?: string;
  /** The hub's display name here (default: the offer's name or the SSH target). */
  name?: string;
  /** The SSH destination when the offer names none, or for a bare code. */
  sshTarget?: string;
  /** The hub's instance on the SSH host (default: the offer's). */
  instance?: string;
  /** Absolute path of the remote hub's executable (default: the offer's). */
  binary?: string;
  /** The hub's static X25519 public key, 64 hex or base64url; a bare code needs it. */
  hubKey?: string;
}

/** Result of pairing by code: the hub paired and stored, or why not (a
 * PairingErrorCode of the hub's, or the desktop's own code). */
export type PairOfferResult =
  { ok: true; status: 'paired'; hub: PairedHubSummary } | { ok: false; error: string; message?: string; stderr?: string };

/** Where a pairing by code is. */
export const HubPairStage = {
  /** Reaching the hub and running the handshake. */
  Connecting: 'connecting',
  /** The hub took the code; an administrator compares fingerprints and decides. */
  Waiting: 'waiting',
  Approved: 'approved',
  Rejected: 'rejected',
  Expired: 'expired',
  Cancelled: 'cancelled',
  Error: 'error',
} as const;
export type HubPairStage = (typeof HubPairStage)[keyof typeof HubPairStage];

/** Progress of a pairing by code, pushed by the desktop shell. */
export interface HubPairProgress {
  stage: HubPairStage;
  hubId?: string;
  /** Epoch ms (the hub's clock) by which the administrator decides. */
  decideBy?: number;
  /** This device's key fingerprint, which the administrator compares with theirs. */
  fingerprint?: string;
  /** The hub's id of the pending request. */
  requestId?: string;
  /** The failure's code at `error`, `expired` and `rejected`. */
  error?: string;
}

// ---- Schemas ----

const PAIR_SSH_KEYS: ReadonlySet<string> = new Set(['target', 'instance', 'name', 'deviceName', 'serverPubkey', 'binary']);
const PAIR_OFFER_KEYS: ReadonlySet<string> = new Set(['offer', 'deviceName', 'name', 'sshTarget', 'instance', 'binary', 'hubKey']);
const HUB_PAIR_STAGES: ReadonlySet<string> = new Set(Object.values(HubPairStage));
// Four groups of four Crockford base32 characters (backend/shared/proto/hublink/pairing.ts keyFingerprint).
const KEY_FINGERPRINT_RE = /^[0-9A-HJKMNP-TV-Z]{4}(?: [0-9A-HJKMNP-TV-Z]{4}){3}$/;
// Control characters other than tab and line breaks, which a pasted offer may hold.
const OFFER_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** A failed pairing's `{ok: false, error, message?, stderr?}`. */
function decodePairFailure(raw: Record<string, unknown>): DecodeResult<{ ok: false; error: string; message?: string; stderr?: string }> {
  if (typeof raw.error !== 'string' || !raw.error || raw.error.length > 64) return fail('invalid error');
  const out: { ok: false; error: string; message?: string; stderr?: string } = { ok: false, error: raw.error };
  if (typeof raw.message === 'string') out.message = raw.message.slice(0, CONTRACT_LIMITS.maxHubErrorLen);
  if (typeof raw.stderr === 'string') out.stderr = raw.stderr.slice(0, CONTRACT_LIMITS.maxHubStderrLen);
  return ok(out);
}

const pairSshArgsSchema: Schema<PairSshArgs> = {
  description: 'SSH pairing arguments',
  limits: {
    maxTargetLen: CONTRACT_LIMITS.maxSshTargetLen,
    maxInstanceLen: CONTRACT_LIMITS.maxInstanceLen,
    maxNameLen: CONTRACT_LIMITS.maxHubNameLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!PAIR_SSH_KEYS.has(k)) return fail('unexpected key');
    }
    if (
      typeof raw.target !== 'string' ||
      !raw.target.trim() ||
      raw.target.length > CONTRACT_LIMITS.maxSshTargetLen ||
      CONTROL_CHARS.test(raw.target)
    ) {
      return fail('invalid target');
    }
    const out: PairSshArgs = { target: raw.target.trim() };
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !INSTANCE_RE.test(raw.instance)) return fail('invalid instance');
      out.instance = raw.instance;
    }
    if (raw.name !== undefined && raw.name !== '') {
      if (typeof raw.name !== 'string' || raw.name.length > CONTRACT_LIMITS.maxHubNameLen || CONTROL_CHARS.test(raw.name)) {
        return fail('invalid name');
      }
      out.name = raw.name.trim();
    }
    if (raw.deviceName !== undefined && raw.deviceName !== '') {
      if (
        typeof raw.deviceName !== 'string' ||
        raw.deviceName.length > CONTRACT_LIMITS.maxHubNameLen ||
        CONTROL_CHARS.test(raw.deviceName)
      ) {
        return fail('invalid deviceName');
      }
      out.deviceName = raw.deviceName.trim();
    }
    if (raw.serverPubkey !== undefined && raw.serverPubkey !== '') {
      if (typeof raw.serverPubkey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(raw.serverPubkey.trim())) {
        return fail('invalid serverPubkey');
      }
      out.serverPubkey = raw.serverPubkey.trim().toLowerCase();
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return fail('invalid binary');
      out.binary = raw.binary;
    }
    return ok(out);
  },
};

const pairSshResultSchema: Schema<PairSshResult> = {
  description: 'SSH pairing result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid pair result');
    if (raw.ok) {
      if (raw.status === 'paired') {
        const hub = decodePairedHubSummary(raw.hub);
        return hub ? ok({ ok: true, status: 'paired', hub }) : fail('invalid paired hub');
      }
      if (raw.status === 'pending_approval') {
        if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
        if (typeof raw.requestId !== 'string' || !raw.requestId || raw.requestId.length > 128) return fail('invalid requestId');
        if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return fail('invalid expiresAt');
        return ok({ ok: true, status: 'pending_approval', hubId: raw.hubId, requestId: raw.requestId, expiresAt: raw.expiresAt });
      }
      return fail('invalid pair status');
    }
    return decodePairFailure(raw);
  },
};

const pairOfferArgsSchema: Schema<PairOfferArgs> = {
  description: 'pairing by code arguments',
  limits: {
    maxOfferLen: CONTRACT_LIMITS.maxPairOfferLen,
    maxTargetLen: CONTRACT_LIMITS.maxSshTargetLen,
    maxNameLen: CONTRACT_LIMITS.maxHubNameLen,
    maxBinaryBytes: CONTRACT_LIMITS.maxHubBinaryBytes,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!PAIR_OFFER_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.offer !== 'string' || raw.offer.length > CONTRACT_LIMITS.maxPairOfferLen || OFFER_CONTROL_CHARS.test(raw.offer)) {
      return fail('invalid offer');
    }
    const offer = raw.offer.trim();
    if (!offer) return fail('invalid offer');
    const out: PairOfferArgs = { offer };
    const deviceName = optionalText(raw.deviceName, CONTRACT_LIMITS.maxHubNameLen);
    if (deviceName === null) return fail('invalid deviceName');
    if (deviceName) out.deviceName = deviceName;
    const name = optionalText(raw.name, CONTRACT_LIMITS.maxHubNameLen);
    if (name === null) return fail('invalid name');
    if (name) out.name = name;
    const sshTarget = optionalText(raw.sshTarget, CONTRACT_LIMITS.maxSshTargetLen);
    // ssh would read a target starting with '-' as an option.
    if (sshTarget === null || sshTarget?.startsWith('-') || (sshTarget && /\s/.test(sshTarget))) return fail('invalid sshTarget');
    if (sshTarget) out.sshTarget = sshTarget;
    if (raw.instance !== undefined && raw.instance !== '') {
      if (typeof raw.instance !== 'string' || !INSTANCE_RE.test(raw.instance)) return fail('invalid instance');
      out.instance = raw.instance;
    }
    if (raw.binary !== undefined && raw.binary !== '') {
      if (!isValidHubBinary(raw.binary)) return fail('invalid binary');
      out.binary = raw.binary;
    }
    if (raw.hubKey !== undefined && raw.hubKey !== '') {
      if (typeof raw.hubKey !== 'string' || !isValidHubKey(raw.hubKey.trim())) return fail('invalid hubKey');
      out.hubKey = raw.hubKey.trim();
    }
    return ok(out);
  },
};

const pairOfferResultSchema: Schema<PairOfferResult> = {
  description: 'pairing by code result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid pair result');
    if (!raw.ok) return decodePairFailure(raw);
    if (raw.status !== 'paired') return fail('invalid pair status');
    const hub = decodePairedHubSummary(raw.hub);
    return hub ? ok({ ok: true, status: 'paired', hub }) : fail('invalid paired hub');
  },
};

const hubPairProgressSchema: Schema<HubPairProgress> = {
  description: 'pairing by code progress',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.stage !== 'string' || !HUB_PAIR_STAGES.has(raw.stage)) return fail('invalid stage');
    const out: HubPairProgress = { stage: raw.stage as HubPairStage };
    if (raw.hubId !== undefined) {
      if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
      out.hubId = raw.hubId;
    }
    if (raw.decideBy !== undefined) {
      if (typeof raw.decideBy !== 'number' || !Number.isSafeInteger(raw.decideBy) || raw.decideBy <= 0) return fail('invalid decideBy');
      out.decideBy = raw.decideBy;
    }
    if (raw.fingerprint !== undefined) {
      if (typeof raw.fingerprint !== 'string' || !KEY_FINGERPRINT_RE.test(raw.fingerprint)) return fail('invalid fingerprint');
      out.fingerprint = raw.fingerprint;
    }
    if (raw.requestId !== undefined) {
      if (
        typeof raw.requestId !== 'string' ||
        !raw.requestId ||
        raw.requestId.length > CONTRACT_LIMITS.maxPairRequestIdLen ||
        CONTROL_CHARS.test(raw.requestId)
      ) {
        return fail('invalid requestId');
      }
      out.requestId = raw.requestId;
    }
    if (raw.error !== undefined) {
      if (typeof raw.error !== 'string' || !raw.error || raw.error.length > 64 || CONTROL_CHARS.test(raw.error))
        return fail('invalid error');
      out.error = raw.error;
    }
    return ok(out);
  },
};

// ---- Endpoints ----

export const HUB_PAIR_ENDPOINTS = {
  'hubs.pairSsh': {
    name: 'hubs.pairSsh',
    channel: 'desktop:hubs-pair-ssh',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: pairSshArgsSchema,
    result: pairSshResultSchema,
    fallback: { ok: false, error: 'unavailable' } as PairSshResult,
  },
  'hubs.pairOffer': {
    name: 'hubs.pairOffer',
    channel: 'desktop:hubs-pair-offer',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: pairOfferArgsSchema,
    result: pairOfferResultSchema,
    fallback: { ok: false, error: 'unavailable' } as PairOfferResult,
  },
  'hubs.cancelPair': {
    name: 'hubs.cancelPair',
    channel: 'desktop:hubs-cancel-pair',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.pairProgress': {
    name: 'hubs.pairProgress',
    channel: 'desktop:hubs-pair-progress',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubPairProgressSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
