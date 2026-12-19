import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  MAIN_ONLY,
  booleanSchema,
  voidSchema,
  CONTROL_CHARS,
  CONTRACT_LIMITS,
  HEX64_RE,
  INSTANCE_RE,
  integerSchema,
  hubIdSchema,
  boundedList,
  plainText,
  text,
  omitUndefined,
  emptyAsAbsent,
} from './schema';

// Standard base64 of a 32-byte SHA-256: 43 characters, the last with two zero bits, and one '='.
const SPKI_PIN_RE = /^sha256\/[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
// An X25519 public key: 64 hex, or unpadded base64url of 32 bytes (a pairing offer's form).
const HUB_KEY_RE = /^(?:[0-9a-fA-F]{64}|[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/;

/** Whether v is a hub's WSS endpoint as an address may hold it: `wss://`
 * with a host, without credentials, bounded, without control characters. */
export function isValidWssHubUrl(v: unknown): v is string {
  if (typeof v !== 'string' || !v || v.length > CONTRACT_LIMITS.maxHubUrlLen || CONTROL_CHARS.test(v) || /\s/.test(v)) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  return u.protocol === 'wss:' && u.hostname !== '' && u.username === '' && u.password === '';
}

/** Whether v is a certificate's SPKI pin: `sha256/<base64 of 32 bytes>`. */
export function isValidSpkiPin(v: unknown): v is string {
  return typeof v === 'string' && SPKI_PIN_RE.test(v);
}

/** Whether v is the path of a remote hub's executable: absolute, at most
 * maxHubBinaryBytes of UTF-8, without control characters. */
export function isValidHubBinary(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.startsWith('/') &&
    !CONTROL_CHARS.test(v) &&
    new TextEncoder().encode(v).byteLength <= CONTRACT_LIMITS.maxHubBinaryBytes
  );
}

/** Whether v is a hub's static public key as PairOfferArgs `hubKey` takes it. */
export function isValidHubKey(v: unknown): v is string {
  return typeof v === 'string' && HUB_KEY_RE.test(v);
}

const limits = CONTRACT_LIMITS;
const state = z.enum([
  'local',
  'disconnected',
  'connecting',
  'connected',
  'pairing',
  'revoked',
  'upgrade_required',
  'unsupported_address',
  'key_mismatch',
  'error',
]);
export const hubExecutable = {
  instance: emptyAsAbsent(z.string().check(z.regex(INSTANCE_RE))),
  binary: emptyAsAbsent(z.custom<string>(isValidHubBinary)),
};
const known = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ssh'), target: plainText(limits.maxSshTargetLen), ...hubExecutable }),
  z.object({ kind: z.literal('wss'), url: z.custom<string>(isValidWssHubUrl), spkiPin: emptyAsAbsent(z.custom<string>(isValidSpkiPin)) }),
  z.object({ kind: z.literal('rtc'), hubId: hubIdSchema, cloudUrl: emptyAsAbsent(plainText(limits.maxWebUrlLen)) }),
]);
// A future address may round-trip, but a malformed known one must fail.
const unknownAddress = z
  .looseObject({ kind: plainText(32).check(z.refine((k) => !['ssh', 'rtc', 'wss'].includes(k))) })
  .check(z.refine((v) => Object.keys(v).length <= 32));
const address = z.union([known, unknownAddress]).check(z.overwrite(omitUndefined));
const key = z.string().check(z.regex(HEX64_RE));
const transport = z.enum(['rtc', 'ssh', 'wss']);
const status = {
  build: text(limits.maxHubBuildLen),
  apiVersion: integerSchema.check(z.gte(1)),
  error: text(limits.maxHubErrorLen),
  errorCode: text(64),
  stderr: text(limits.maxHubStderrLen),
};
export const pairedHubSchema = z
  .object({
    id: hubIdSchema,
    name: text(limits.maxHubNameLen, 1),
    address,
    pubkey: key,
    notifications: z.boolean(),
    supportedAddress: z.boolean(),
    state,
    transport: z.optional(transport),
    build: z.optional(status.build),
    apiVersion: z.optional(status.apiVersion),
    caps: z.optional(boundedList(text(64, 1), limits.maxHubCaps)),
    error: z.optional(status.error),
    errorCode: z.optional(status.errorCode),
    stderr: z.optional(status.stderr),
  })
  .check(z.overwrite(omitUndefined));
const hubListSnapshotSchema = z.strictObject({
  activeHubId: hubIdSchema,
  devicePubkey: z.union([z.literal(''), key]),
  catalogError: z.optional(z.literal(true)),
  hubs: boundedList(pairedHubSchema, limits.maxHubs),
});
const hubNotificationsArgsSchema = z.strictObject({ hubId: hubIdSchema, enabled: z.boolean() });
// Live status remains useful when an optional field is unreadable.
const bestEffort = <T extends z.ZodMiniType>(schema: T) => z.catch(z.optional(schema), undefined);
const hubStatusEventSchema = z
  .object({
    hubId: hubIdSchema,
    state,
    transport: z.optional(transport),
    build: bestEffort(status.build),
    apiVersion: bestEffort(status.apiVersion),
    caps: bestEffort(boundedList(text(64), limits.maxHubCaps)),
    error: bestEffort(status.error),
    errorCode: bestEffort(status.errorCode),
    stderr: bestEffort(status.stderr),
    activeHubId: bestEffort(hubIdSchema),
  })
  .check(z.overwrite(omitUndefined));

export type KnownHubAddress = z.output<typeof known>;
export type UnknownHubAddress = z.output<typeof unknownAddress>;
export type HubAddress = z.output<typeof address>;
export type HubConnectionState = z.output<typeof state>;
export type PairedHubSummary = z.output<typeof pairedHubSchema>;
export type HubListSnapshot = z.output<typeof hubListSnapshotSchema>;
export type HubNotificationsArgs = z.output<typeof hubNotificationsArgsSchema>;
export type HubStatusEvent = z.output<typeof hubStatusEventSchema>;

export const HUB_CORE_ENDPOINTS = {
  'hubs.list': {
    name: 'hubs.list',
    channel: 'desktop:hubs-list',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: hubListSnapshotSchema,
    fallback: { activeHubId: 'local', devicePubkey: '', hubs: [] } as HubListSnapshot,
  },
  'hubs.remove': {
    name: 'hubs.remove',
    channel: 'desktop:hubs-remove',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.switchWindowHub': {
    name: 'hubs.switchWindowHub',
    channel: 'desktop:hubs-switch-window',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.reconnect': {
    name: 'hubs.reconnect',
    channel: 'desktop:hubs-reconnect',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubIdSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.setNotifications': {
    name: 'hubs.setNotifications',
    channel: 'desktop:hubs-set-notifications',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubNotificationsArgsSchema,
    result: booleanSchema,
    fallback: false,
  },
  'hubs.status': {
    name: 'hubs.status',
    channel: 'desktop:hubs-status',
    kind: 'event',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: hubStatusEventSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
