// Ed25519-signed dependency update manifest (deps-manifest.v1.json + .sig).
//
// Zero TOFU: release signing public keys are compiled into PINNED_MANIFEST_PUBKEYS.
// Every manifest is verified over its exact raw UTF-8 JSON bytes before JSON
// parsing, then strictly schema-validated and checked against monotonic anti-
// downgrade sequence numbers (`seq >= lastSeq`) and optional expiry timestamps.
import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { catalogModelsSchema, type CatalogModel } from './model-catalog.ts';

/** Supported manifest schema version. */
export const MANIFEST_VERSION = 1 as const;

/** Bounds the manifest JSON payload (512 KiB). */
export const MAX_MANIFEST_BYTES = 512 << 10;

/** Bounds the base64 Ed25519 signature file (.sig). */
export const MAX_SIG_BYTES = 1024;

/** Remote update channels that serve signed manifests. */
export const MANIFEST_CHANNELS = ['stable', 'beta'] as const;
export type ManifestChannel = (typeof MANIFEST_CHANNELS)[number];

/** All managed dependency identifiers controlled by manifests and overrides. */
export const MANAGED_DEP_IDS = [
  'claude-agent-sdk',
  'subscription-gates',
  'code-server',
  'ai-runtime',
  'js-runtime',
  'model-catalog',
] as const;
export type ManagedDepId = (typeof MANAGED_DEP_IDS)[number];

export interface ManifestPublicKey {
  readonly id: string;
  readonly pem: string;
  /** Retired keys are retained for reference but never accepted for verification. */
  readonly retired?: boolean;
}

/** Compiled-in Ed25519 SPKI release signing public keys (zero TOFU).
 * Key rotation adds the next release key before retiring the previous one. */
export const PINNED_MANIFEST_PUBKEYS: readonly ManifestPublicKey[] = Object.freeze([
  Object.freeze({
    id: 'release-2026-v1',
    pem: ['-----BEGIN PUBLIC KEY-----', 'MCowBQYDK2VwAyEACZIZdf6LgK5D8+ywTgpmy98icUUckNaRMVmeHvfXG2I=', '-----END PUBLIC KEY-----'].join(
      '\n',
    ),
  }),
]);

export interface NpmTarballPin {
  readonly name?: string;
  readonly version: string;
  readonly file: string;
  readonly integrity: string;
  readonly entry?: string;
  readonly entrySha256: string;
  readonly files?: readonly string[];
}

export interface SubscriptionGatePin {
  readonly minVersion?: string;
  readonly verified?: boolean;
}

export interface CodeServerPin {
  readonly version: string;
  readonly sha256?: Readonly<Record<string, string>>;
}

export interface AiRuntimeArtifactPin {
  readonly name: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface AiRuntimePin {
  readonly version: string;
  readonly artifacts: Readonly<Record<string, AiRuntimeArtifactPin>>;
}

export type JsRuntimeArtifactPin = AiRuntimeArtifactPin;

export interface JsRuntimePin {
  readonly version: string;
  readonly artifacts: Readonly<Record<string, JsRuntimeArtifactPin>>;
}

export interface ModelCatalogPin {
  readonly version: string;
  readonly sha256: string;
  readonly models?: readonly CatalogModel[];
}

export interface DepsManifestArtifacts {
  readonly 'claude-agent-sdk'?: NpmTarballPin;
  readonly 'subscription-gates'?: Readonly<Record<string, SubscriptionGatePin>>;
  readonly 'code-server'?: CodeServerPin;
  readonly 'ai-runtime'?: AiRuntimePin;
  readonly 'js-runtime'?: JsRuntimePin;
  readonly 'model-catalog'?: ModelCatalogPin;
}

export interface DepsManifestV1 {
  readonly version: 1;
  readonly seq: number;
  readonly channel: ManifestChannel;
  readonly publishedAt: string;
  readonly expiresAt?: string;
  readonly artifacts: DepsManifestArtifacts;
}

export type ManifestErrorCode =
  | 'manifest_too_large'
  | 'manifest_bad_signature'
  | 'manifest_untrusted'
  | 'manifest_invalid_json'
  | 'manifest_invalid_schema'
  | 'manifest_channel_mismatch'
  | 'manifest_downgrade'
  | 'manifest_expired';

export type VerifyManifestResult =
  | { readonly ok: true; readonly manifest: DepsManifestV1; readonly keyId: string; readonly rawSha256: string }
  | { readonly ok: false; readonly code: ManifestErrorCode; readonly message: string };

export interface VerifyManifestOptions {
  /** Monotonic anti-downgrade floor: manifests with `seq < lastSeq` are rejected. */
  readonly lastSeq?: number;
  /** Wall-clock timestamp in ms for expiry evaluation (defaults to Date.now()). */
  readonly now?: number;
  /** If provided, manifest.channel must match expectedChannel. */
  readonly expectedChannel?: ManifestChannel;
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const NPM_PKG_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]{1,128}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Maximum individual archive size allowed in manifest metadata (2 GiB). */
const MAX_MANIFEST_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;

/** Whether s is a 64-character lowercase hexadecimal SHA-256 digest. */
export function isValidSha256(s: string): boolean {
  return HEX64_RE.test(s);
}

/** Whether s is a valid Subresource Integrity SHA-512 string (`sha512-<base64>` encoding 64 bytes). */
export function isValidSha512Sri(s: string): boolean {
  if (!s.startsWith('sha512-')) return false;
  const b64 = s.slice('sha512-'.length);
  if (b64.length < 86 || b64.length > 90 || !BASE64_RE.test(b64)) return false;
  const decoded = Buffer.from(b64, 'base64');
  return decoded.byteLength === 64 && decoded.toString('base64') === b64;
}

/** Whether s is a single safe filename without path traversal, separators, leading dots or control chars. */
export function isSafeFilename(s: string): boolean {
  if (!SAFE_FILENAME_RE.test(s)) return false;
  if (s.includes('..') || s.includes('/') || s.includes('\\') || s.includes('\0')) return false;
  return true;
}

/** Whether s is a strict X.Y.Z semver string (optional prerelease/build). */
export function isValidSemver(s: string): boolean {
  return s.length <= 64 && SEMVER_RE.test(s) && !s.includes('..');
}

/** Whether s is a safe non-traversing version identifier (e.g. semver or catalog tag). */
export function isValidVersionTag(s: string): boolean {
  return SAFE_VERSION_RE.test(s) && !s.includes('..');
}

function isValidIsoTimestamp(s: string): boolean {
  if (s.length < 10 || s.length > 64) return false;
  // Require explicit ISO-8601 date-time with timezone indicator (Z or +/-HH:MM).
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(s)) return false;
  return Number.isFinite(Date.parse(s));
}

const sha256Schema = z.string().refine(isValidSha256, 'must be a 64-character lowercase hex sha256');
const sha512SriSchema = z.string().refine(isValidSha512Sri, 'must be a valid sha512-<base64> SRI digest');
const safeFilenameSchema = z.string().refine(isSafeFilename, 'unsafe filename');
const semverSchema = z.string().refine(isValidSemver, 'must be a valid semver string');
const versionTagSchema = z.string().refine(isValidVersionTag, 'invalid version tag');
const safeKeySchema = z.string().regex(SAFE_KEY_RE, 'invalid key');

export const npmTarballPinSchema = z.object({
  name: z.string().regex(NPM_PKG_RE, 'invalid package name').optional(),
  version: semverSchema,
  file: safeFilenameSchema,
  integrity: sha512SriSchema,
  entry: safeFilenameSchema.optional(),
  entrySha256: sha256Schema,
  files: z.array(safeFilenameSchema).min(1).max(32).optional(),
});

export const subscriptionGatePinSchema = z.object({
  minVersion: semverSchema.optional(),
  verified: z.boolean().optional(),
});

export const subscriptionGatesPinSchema = z.record(safeKeySchema, subscriptionGatePinSchema);

export const codeServerPinSchema = z.object({
  version: semverSchema,
  sha256: z.record(safeFilenameSchema, sha256Schema).optional(),
});

export const aiRuntimeArtifactPinSchema = z.object({
  name: safeFilenameSchema,
  sha256: sha256Schema,
  sizeBytes: z.number().int().positive().max(MAX_MANIFEST_ARTIFACT_BYTES),
});

export const aiRuntimePinSchema = z.object({
  version: semverSchema,
  artifacts: z.record(safeKeySchema, aiRuntimeArtifactPinSchema),
});

export const jsRuntimeArtifactPinSchema = aiRuntimeArtifactPinSchema;
export const jsRuntimePinSchema = aiRuntimePinSchema;

export const modelCatalogPinSchema = z.object({
  version: versionTagSchema,
  sha256: sha256Schema,
  models: catalogModelsSchema.optional(),
});

export const manifestV1Schema = z.object({
  version: z.literal(MANIFEST_VERSION),
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  channel: z.enum(MANIFEST_CHANNELS),
  publishedAt: z.string().refine(isValidIsoTimestamp, 'publishedAt must be an ISO-8601 timestamp'),
  expiresAt: z.string().refine(isValidIsoTimestamp, 'expiresAt must be an ISO-8601 timestamp').optional(),
  artifacts: z.object({
    'claude-agent-sdk': npmTarballPinSchema.optional(),
    'subscription-gates': subscriptionGatesPinSchema.optional(),
    'code-server': codeServerPinSchema.optional(),
    'ai-runtime': aiRuntimePinSchema.optional(),
    'js-runtime': jsRuntimePinSchema.optional(),
    'model-catalog': modelCatalogPinSchema.optional(),
  }),
});

/** Decodes a base64 Ed25519 signature string into its exact 64 bytes, or null if malformed. */
function decodeEd25519Signature(sigBase64: string): Buffer | null {
  if (typeof sigBase64 !== 'string') return null;
  const trimmed = sigBase64.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SIG_BYTES) return null;
  // Strip interior newlines only if standard base64 wrapping; reject arbitrary whitespace/garbage.
  const compact = trimmed.replace(/\r?\n/g, '');
  if (!BASE64_RE.test(compact)) return null;
  const buf = Buffer.from(compact, 'base64');
  if (buf.byteLength !== 64) return null;
  if (buf.toString('base64') !== compact) return null;
  return buf;
}

// Callers choose trust roots for their own purpose. Never read keys from
// the candidate itself or accept an unsigned fallback.
export function verifySignedJson(
  rawJson: string | Uint8Array,
  sigBase64: string,
  pubkeys: readonly ManifestPublicKey[],
): { ok: true; parsed: unknown; keyId: string; rawSha256: string } | Extract<VerifyManifestResult, { ok: false }> {
  const bytes =
    typeof rawJson === 'string' ? Buffer.from(rawJson, 'utf8') : Buffer.from(rawJson.buffer, rawJson.byteOffset, rawJson.byteLength);

  if (bytes.byteLength === 0 || bytes.byteLength > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      code: 'manifest_too_large',
      message: `manifest must be between 1 and ${MAX_MANIFEST_BYTES} bytes`,
    };
  }

  const sigBytes = decodeEd25519Signature(sigBase64);
  if (!sigBytes) {
    return {
      ok: false,
      code: 'manifest_bad_signature',
      message: 'signature must be a valid base64-encoded 64-byte Ed25519 signature',
    };
  }

  // Verify signature over raw UTF-8 JSON bytes BEFORE parsing JSON.
  let matchedKeyId: string | undefined;
  for (const pk of pubkeys) {
    if (pk.retired) continue;
    let keyObj: KeyObject;
    try {
      keyObj = createPublicKey(pk.pem);
    } catch {
      continue;
    }
    if (keyObj.asymmetricKeyType !== 'ed25519') continue;
    try {
      if (verify(null, bytes, keyObj, sigBytes)) {
        matchedKeyId = pk.id;
        break;
      }
    } catch {
      // Try next key.
    }
  }
  if (!matchedKeyId) {
    return {
      ok: false,
      code: 'manifest_untrusted',
      message: 'manifest signature does not match any pinned release signing key',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (e) {
    return {
      ok: false,
      code: 'manifest_invalid_json',
      message: `manifest JSON could not be parsed: ${(e as Error).message}`,
    };
  }

  return { ok: true, parsed, keyId: matchedKeyId, rawSha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Verifies an Ed25519-signed dependency manifest JSON against pinned public keys,
 * enforcing size bounds, signature authenticity, strict schema, optional channel
 * matching, monotonic anti-downgrade `seq >= lastSeq`, and expiry. */
export function verifySignedManifest(
  rawJson: string | Uint8Array,
  sigBase64: string,
  pubkeys: readonly ManifestPublicKey[] = PINNED_MANIFEST_PUBKEYS,
  opts: VerifyManifestOptions = {},
): VerifyManifestResult {
  const checked = verifySignedJson(rawJson, sigBase64, pubkeys);
  if (!checked.ok) return checked;
  const { parsed, keyId, rawSha256 } = checked;
  const validated = manifestV1Schema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join('.')}: ` : '';
    return {
      ok: false,
      code: 'manifest_invalid_schema',
      message: `invalid manifest schema (${path}${issue?.message ?? 'validation failed'})`,
    };
  }

  const manifest: DepsManifestV1 = validated.data;

  if (opts.expectedChannel && manifest.channel !== opts.expectedChannel) {
    return {
      ok: false,
      code: 'manifest_channel_mismatch',
      message: `manifest channel ${manifest.channel} does not match expected ${opts.expectedChannel}`,
    };
  }

  const lastSeq = opts.lastSeq ?? 0;
  if (manifest.seq < lastSeq) {
    return {
      ok: false,
      code: 'manifest_downgrade',
      message: `manifest seq ${manifest.seq} is older than last verified seq ${lastSeq}`,
    };
  }

  const now = opts.now ?? Date.now();
  if (manifest.expiresAt !== undefined && Date.parse(manifest.expiresAt) <= now) {
    return {
      ok: false,
      code: 'manifest_expired',
      message: `manifest expired at ${manifest.expiresAt}`,
    };
  }

  return { ok: true, manifest, keyId, rawSha256 };
}

/** Signs raw UTF-8 manifest JSON bytes with an Ed25519 private key PEM, returning base64 signature. */
export function signManifestBytes(rawJson: string | Uint8Array, privateKeyPem: string): string {
  const bytes =
    typeof rawJson === 'string' ? Buffer.from(rawJson, 'utf8') : Buffer.from(rawJson.buffer, rawJson.byteOffset, rawJson.byteLength);
  return sign(null, bytes, privateKeyPem).toString('base64');
}

/** Serializes a manifest to deterministic canonical UTF-8 JSON bytes. */
export function canonicalManifestBytes(manifest: DepsManifestV1): Buffer {
  return Buffer.from(JSON.stringify(manifest) + '\n', 'utf8');
}
