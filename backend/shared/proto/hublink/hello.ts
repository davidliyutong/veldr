// L2 Hello payload encoding, validation, and version/capability negotiation
// (PLAN.md §6.2).
//
// Wire format: UTF-8 JSON inside the Noise IK handshake payload (or plaintext
// control handshake for stdio sessions).

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });

export const HUBLINK_PROLOGUE = UTF8_ENCODER.encode('hublink/1');
export const HUBLINK_PROTO_VERSION = 1;
export const HUBLINK_API_VERSION = 3;
/** The hub preserves file digests and staged modes through node dispatch. */
export const SAVE_PRECONDITIONS_CAPABILITY = 'save.preconditions';

export const MAX_CAPS = 128;
export const MAX_CAP_LEN = 64;
export const MAX_BUILD_LEN = 128;
export const MAX_HELLO_BYTES = 16 * 1024;

const CAP_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export interface VersionRange {
  readonly min: number;
  readonly max: number;
}

export interface Hello {
  readonly proto: VersionRange;
  readonly api: VersionRange;
  readonly caps: readonly string[];
  readonly build: string;
  /** Optional verify key carried in plaintext stdio hello only (never used over Noise). */
  readonly verifyKey?: string;
}

export type HandshakeErrorCode = 'proto_mismatch' | 'api_mismatch' | 'device_unknown' | 'device_revoked' | 'bad_hello' | 'handshake_failed';

export type SessionMode = 'normal' | 'pairing';

export interface HelloAccept {
  readonly ok: true;
  readonly proto: number;
  readonly api: number;
  readonly caps: readonly string[];
  readonly build: string;
  readonly mode?: SessionMode;
  readonly peer?: {
    readonly proto: VersionRange;
    readonly api: VersionRange;
  };
}

export interface HelloReject {
  readonly ok: false;
  readonly error: HandshakeErrorCode;
  readonly proto?: VersionRange;
  readonly api?: VersionRange;
  readonly build?: string;
}

export type HelloReply = HelloAccept | HelloReject;

export class HublinkHandshakeError extends Error {
  readonly code: HandshakeErrorCode;
  readonly peerProto?: VersionRange;
  readonly peerApi?: VersionRange;
  readonly peerBuild?: string;

  constructor(code: HandshakeErrorCode, message: string, peer?: { proto?: VersionRange; api?: VersionRange; build?: string }) {
    super(message);
    this.name = 'HublinkHandshakeError';
    this.code = code;
    this.peerProto = peer?.proto;
    this.peerApi = peer?.api;
    this.peerBuild = peer?.build;
  }
}

export function isValidVersionRange(v: unknown): v is VersionRange {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as { min?: unknown; max?: unknown };
  return (
    typeof r.min === 'number' &&
    typeof r.max === 'number' &&
    Number.isInteger(r.min) &&
    Number.isInteger(r.max) &&
    r.min >= 1 &&
    r.max >= r.min &&
    r.max <= 0x7fffffff
  );
}

/** Validates and normalizes a Hello object (returns null if invalid). */
export function validateHello(raw: unknown): Hello | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (!isValidVersionRange(o.proto) || !isValidVersionRange(o.api)) return null;
  if (!Array.isArray(o.caps) || o.caps.length > MAX_CAPS) return null;
  const caps: string[] = [];
  const seen = new Set<string>();
  for (const c of o.caps) {
    if (typeof c !== 'string' || c.length === 0 || c.length > MAX_CAP_LEN || !CAP_PATTERN.test(c)) return null;
    if (!seen.has(c)) {
      seen.add(c);
      caps.push(c);
    }
  }
  if (typeof o.build !== 'string' || o.build.length > MAX_BUILD_LEN) return null;
  if (o.verifyKey !== undefined) {
    if (typeof o.verifyKey !== 'string' || !/^[0-9a-f]{64}$/.test(o.verifyKey)) return null;
  }
  return {
    proto: { min: o.proto.min, max: o.proto.max },
    api: { min: o.api.min, max: o.api.max },
    caps,
    build: o.build,
    ...(o.verifyKey !== undefined ? { verifyKey: o.verifyKey } : {}),
  };
}

/** Validates a server HelloReply payload (returns null if invalid). */
export function validateHelloReply(raw: unknown): HelloReply | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o.ok === true) {
    if (
      typeof o.proto !== 'number' ||
      !Number.isInteger(o.proto) ||
      o.proto < 1 ||
      typeof o.api !== 'number' ||
      !Number.isInteger(o.api) ||
      o.api < 1
    ) {
      return null;
    }
    if (!Array.isArray(o.caps) || o.caps.length > MAX_CAPS) return null;
    const caps: string[] = [];
    for (const c of o.caps) {
      if (typeof c !== 'string' || !CAP_PATTERN.test(c)) return null;
      caps.push(c);
    }
    if (typeof o.build !== 'string' || o.build.length > MAX_BUILD_LEN) return null;
    if (o.mode !== undefined && o.mode !== 'normal' && o.mode !== 'pairing') return null;
    let peer: { proto: VersionRange; api: VersionRange } | undefined;
    if (o.peer !== undefined) {
      if (typeof o.peer !== 'object' || o.peer === null) return null;
      const p = o.peer as Record<string, unknown>;
      if (!isValidVersionRange(p.proto) || !isValidVersionRange(p.api)) return null;
      peer = { proto: { min: p.proto.min, max: p.proto.max }, api: { min: p.api.min, max: p.api.max } };
    }
    return {
      ok: true,
      proto: o.proto,
      api: o.api,
      caps,
      build: o.build,
      ...(o.mode ? { mode: o.mode } : {}),
      ...(peer ? { peer } : {}),
    };
  }
  if (o.ok === false) {
    const validErrors = new Set<HandshakeErrorCode>([
      'proto_mismatch',
      'api_mismatch',
      'device_unknown',
      'device_revoked',
      'bad_hello',
      'handshake_failed',
    ]);
    if (typeof o.error !== 'string' || !validErrors.has(o.error as HandshakeErrorCode)) return null;
    const proto = o.proto !== undefined ? (isValidVersionRange(o.proto) ? { min: o.proto.min, max: o.proto.max } : null) : undefined;
    const api = o.api !== undefined ? (isValidVersionRange(o.api) ? { min: o.api.min, max: o.api.max } : null) : undefined;
    if (proto === null || api === null) return null;
    if (o.build !== undefined && (typeof o.build !== 'string' || o.build.length > MAX_BUILD_LEN)) return null;
    return {
      ok: false,
      error: o.error as HandshakeErrorCode,
      ...(proto ? { proto } : {}),
      ...(api ? { api } : {}),
      ...(typeof o.build === 'string' ? { build: o.build } : {}),
    };
  }
  return null;
}

/** Deterministic UTF-8 JSON serialization for Hello (canonical key order). */
export function encodeHello(hello: Hello): Uint8Array {
  const valid = validateHello(hello);
  if (!valid) throw new HublinkHandshakeError('bad_hello', 'invalid Hello payload');
  const obj: Record<string, unknown> = {
    proto: { min: valid.proto.min, max: valid.proto.max },
    api: { min: valid.api.min, max: valid.api.max },
    caps: [...valid.caps],
    build: valid.build,
  };
  if (valid.verifyKey !== undefined) obj.verifyKey = valid.verifyKey;
  const bytes = UTF8_ENCODER.encode(JSON.stringify(obj));
  if (bytes.byteLength > MAX_HELLO_BYTES) {
    throw new HublinkHandshakeError('bad_hello', `Hello payload ${bytes.byteLength} exceeds ${MAX_HELLO_BYTES}`);
  }
  return bytes;
}

/** Parses and validates a Hello payload from UTF-8 JSON bytes. */
export function decodeHello(bytes: Uint8Array): Hello {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_HELLO_BYTES) {
    throw new HublinkHandshakeError('bad_hello', `Hello payload length ${bytes.byteLength} out of bounds`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_DECODER.decode(bytes));
  } catch {
    throw new HublinkHandshakeError('bad_hello', 'Hello payload is not valid JSON');
  }
  const valid = validateHello(parsed);
  if (!valid) throw new HublinkHandshakeError('bad_hello', 'Hello payload failed schema validation');
  return valid;
}

/** Deterministic UTF-8 JSON serialization for HelloReply. */
export function encodeHelloReply(reply: HelloReply): Uint8Array {
  const valid = validateHelloReply(reply);
  if (!valid) throw new HublinkHandshakeError('bad_hello', 'invalid HelloReply payload');
  let obj: Record<string, unknown>;
  if (valid.ok) {
    obj = {
      ok: true,
      proto: valid.proto,
      api: valid.api,
      caps: [...valid.caps],
      build: valid.build,
    };
    if (valid.mode) obj.mode = valid.mode;
    if (valid.peer) {
      obj.peer = {
        proto: { min: valid.peer.proto.min, max: valid.peer.proto.max },
        api: { min: valid.peer.api.min, max: valid.peer.api.max },
      };
    }
  } else {
    obj = { ok: false, error: valid.error };
    if (valid.proto) obj.proto = { min: valid.proto.min, max: valid.proto.max };
    if (valid.api) obj.api = { min: valid.api.min, max: valid.api.max };
    if (valid.build !== undefined) obj.build = valid.build;
  }
  const bytes = UTF8_ENCODER.encode(JSON.stringify(obj));
  if (bytes.byteLength > MAX_HELLO_BYTES) {
    throw new HublinkHandshakeError('bad_hello', `HelloReply payload ${bytes.byteLength} exceeds ${MAX_HELLO_BYTES}`);
  }
  return bytes;
}

/** Parses and validates a HelloReply payload from UTF-8 JSON bytes. */
export function decodeHelloReply(bytes: Uint8Array): HelloReply {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_HELLO_BYTES) {
    throw new HublinkHandshakeError('bad_hello', `HelloReply payload length ${bytes.byteLength} out of bounds`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_DECODER.decode(bytes));
  } catch {
    throw new HublinkHandshakeError('bad_hello', 'HelloReply payload is not valid JSON');
  }
  const valid = validateHelloReply(parsed);
  if (!valid) throw new HublinkHandshakeError('bad_hello', 'HelloReply payload failed schema validation');
  return valid;
}

/** Picks the highest common version between two inclusive ranges, or null if disjoint. */
export function negotiateVersion(a: VersionRange, b: VersionRange): number | null {
  const lo = Math.max(a.min, b.min);
  const hi = Math.min(a.max, b.max);
  return lo <= hi ? hi : null;
}

export interface NegotiatedHello {
  readonly proto: number;
  readonly api: number;
  /** Intersection of client and server advertised capabilities (in server order). */
  readonly caps: readonly string[];
}

export type NegotiationOutcome =
  { readonly ok: true; readonly negotiated: NegotiatedHello } | { readonly ok: false; readonly error: 'proto_mismatch' | 'api_mismatch' };

/** Negotiates highest common proto and api versions and common capabilities. */
export function negotiateHello(client: Hello, server: Hello): NegotiationOutcome {
  const proto = negotiateVersion(client.proto, server.proto);
  if (proto === null) return { ok: false, error: 'proto_mismatch' };
  const api = negotiateVersion(client.api, server.api);
  if (api === null) return { ok: false, error: 'api_mismatch' };
  const clientCaps = new Set(client.caps);
  const caps = server.caps.filter((c) => clientCaps.has(c));
  return { ok: true, negotiated: { proto, api, caps } };
}
