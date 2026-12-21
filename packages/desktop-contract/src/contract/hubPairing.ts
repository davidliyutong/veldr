import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  MAIN_ONLY,
  booleanSchema,
  voidSchema,
  CONTRACT_LIMITS as limits,
  hubIdSchema,
  plainText,
  text,
  clippedText,
  omitUndefined,
  emptyAsAbsent,
} from './schema';

import { hubExecutable, isValidHubKey, pairedHubSchema } from './hubs';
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

// Four groups of four Crockford base32 characters (backend/shared/proto/pairing/request.ts keyFingerprint).
const KEY_FINGERPRINT_RE = /^[0-9A-HJKMNP-TV-Z]{4}(?: [0-9A-HJKMNP-TV-Z]{4}){3}$/;
// Control characters other than tab and line breaks, which a pasted offer may hold.
const OFFER_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

const sshName = z.optional(
  z.pipe(
    emptyAsAbsent(plainText(limits.maxHubNameLen)),
    z.transform((v) => v?.trim()),
  ),
);
const pairSshArgsSchema = z
  .strictObject({
    ...hubExecutable,
    name: sshName,
    deviceName: sshName,
    target: plainText(limits.maxSshTargetLen).check(z.trim(), z.minLength(1)),
    serverPubkey: emptyAsAbsent(z.string().check(z.trim(), z.regex(/^[0-9a-fA-F]{64}$/), z.toLowerCase())),
  })
  .check(z.overwrite(omitUndefined));

const name = emptyAsAbsent(plainText(limits.maxHubNameLen).check(z.trim()));
const pairOfferArgsSchema = z
  .strictObject({
    ...hubExecutable,
    name,
    deviceName: name,
    offer: text(limits.maxPairOfferLen).check(
      z.refine((s) => !OFFER_CONTROL_CHARS.test(s)),
      z.trim(),
      z.minLength(1),
    ),
    // ssh would read a target starting with '-' as an option.
    sshTarget: emptyAsAbsent(
      plainText(limits.maxSshTargetLen).check(
        z.trim(),
        z.refine((s) => !s.startsWith('-') && !/\s/.test(s)),
      ),
    ),
    hubKey: emptyAsAbsent(z.string().check(z.trim(), z.refine(isValidHubKey))),
  })
  .check(z.overwrite(omitUndefined));

const failure = z
  .object({
    ok: z.literal(false),
    error: text(64, 1),
    message: clippedText(limits.maxHubErrorLen),
    stderr: clippedText(limits.maxHubStderrLen),
  })
  .check(z.overwrite(omitUndefined));
const paired = z.object({ ok: z.literal(true), status: z.literal('paired'), hub: pairedHubSchema });
const pending = z.object({
  ok: z.literal(true),
  status: z.literal('pending_approval'),
  hubId: hubIdSchema,
  requestId: text(128, 1),
  expiresAt: z.number(),
});
const pairSshResultSchema = z.union([paired, pending, failure]);
const pairOfferResultSchema = z.discriminatedUnion('ok', [paired, failure]);
const hubPairProgressSchema = z
  .object({
    stage: z.enum(HubPairStage),
    hubId: z.optional(hubIdSchema),
    decideBy: z.optional(z.int().check(z.gte(1))),
    fingerprint: z.optional(z.string().check(z.regex(KEY_FINGERPRINT_RE))),
    requestId: z.optional(plainText(limits.maxPairRequestIdLen)),
    error: z.optional(plainText(64)),
  })
  .check(z.overwrite(omitUndefined));

export type PairSshArgs = z.output<typeof pairSshArgsSchema>;
export type PairSshResult = z.output<typeof pairSshResultSchema>;
export type PairOfferArgs = z.output<typeof pairOfferArgsSchema>;
export type PairOfferResult = z.output<typeof pairOfferResultSchema>;
export type HubPairProgress = z.output<typeof hubPairProgressSchema>;

const service = plainText(limits.maxWebUrlLen, 1);
const attempt = plainText(128, 1);
const cloudCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.enum(['status', 'directory', 'logout', 'cancelLogin', 'bind']) }),
  z.strictObject({ action: z.literal('login'), url: service }),
  z.strictObject({
    action: z.literal('pair'),
    id: hubIdSchema,
    hubId: hubIdSchema,
    hubPubkey: z.string().check(z.regex(/^[A-Za-z0-9_-]{43}$/)),
  }),
  z.strictObject({ action: z.enum(['confirm', 'cancel']), attemptId: attempt }),
  z.strictObject({ action: z.enum(['remove', 'forget']), id: hubIdSchema }),
]);
const cloudResult = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.literal('error'), error: plainText(64, 1) }),
  z.strictObject({ phase: z.literal('signedOut'), url: z.optional(service) }),
  z.strictObject({
    phase: z.literal('pending'),
    userCode: attempt,
    verificationUrl: service,
    verificationUrlComplete: service,
    expiresAt: z.number(),
  }),
  z.strictObject({ phase: z.literal('signedIn'), username: attempt, url: service }),
  z.strictObject({
    phase: z.literal('directory'),
    hubs: z
      .array(
        z.strictObject({
          hubId: hubIdSchema,
          hubPubkey: plainText(43, 43),
          name: plainText(limits.maxHubNameLen, 1),
          online: z.boolean(),
          id: hubIdSchema,
        }),
      )
      .check(z.maxLength(64)),
  }),
  z.strictObject({ phase: z.literal('verify'), attemptId: attempt, expiresAt: z.number(), hubFingerprint: attempt, fingerprint: attempt }),
  z.strictObject({ phase: z.literal('paired'), id: hubIdSchema }),
  z.strictObject({ phase: z.literal('removed') }),
]);
export type DesktopCloudCommand = z.output<typeof cloudCommand>;
export type DesktopCloudResult = z.output<typeof cloudResult>;
export const HUB_PAIR_ENDPOINTS = {
  'hubs.cloud': {
    name: 'hubs.cloud',
    channel: 'desktop:hubs-cloud',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: cloudCommand,
    result: cloudResult,
    fallback: { phase: 'error', error: 'unavailable' } as DesktopCloudResult,
  },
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
