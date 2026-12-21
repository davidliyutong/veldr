import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_WINDOWS,
  REMOTE_ONLY,
  booleanSchema,
  voidSchema,
  CONTRACT_LIMITS as limits,
  integerSchema,
  intRangeSchema,
  tabIdSchema,
  hubIdSchema,
  text,
  boundedList,
  clippedText,
  omitUndefined,
} from './schema';

const mode = z.enum(['auto', 'manual']);
const error = z.enum([
  'upgrade_required',
  'port_in_use',
  'too_many',
  'bad_request',
  'not_found',
  'disconnected',
  'revoked',
  'listen',
  'unavailable',
]);
const target = { m: tabIdSchema, port: intRangeSchema(1, 65535) };
const label = text(limits.maxForwardLabelLen);
const settings = { ...target, local: z.optional(intRangeSchema(1024, 65535)), mode: z.optional(mode) };
const remoteForwardOpenSchema = z.strictObject({ ...settings, label: z.optional(label) }).check(z.overwrite(omitUndefined));
// Omitting label keeps it unchanged. Only null clears it.
const remoteForwardSetSchema = z.strictObject({ ...settings, label: z.exactOptional(z.nullable(label)) }).check(z.overwrite(omitUndefined));
const remoteForwardStopSchema = z.strictObject(target);
const counter = integerSchema.check(z.gte(0));
const identity = { ...target, hubId: hubIdSchema, local: target.port, mode, label: z.optional(label), created: text(64) };
const forward = z.object({ ...identity, connections: counter, suspended: z.optional(z.boolean()) }).check(z.overwrite(omitUndefined));
const unrestored = z.object({ ...identity, error, attempts: counter, retrying: z.boolean() }).check(z.overwrite(omitUndefined));
// A kept forward the user disabled: not made until `forwards.set` enables it.
const disabled = z
  .object({ ...target, hubId: hubIdSchema, local: target.port, label: z.optional(label), created: text(64) })
  .check(z.overwrite(omitUndefined));
const remoteForwardResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), forward }),
  z.object({ ok: z.literal(false), error, message: clippedText(limits.maxHubErrorLen) }).check(z.overwrite(omitUndefined)),
]);
const snapshot = {
  rev: counter,
  forwards: boundedList(forward, limits.maxForwards),
  unrestored: z.optional(boundedList(unrestored, limits.maxForwards)),
  disabled: z.optional(boundedList(disabled, limits.maxForwards)),
};
const remoteForwardListSchema = z
  .object({
    ...snapshot,
    ok: z.boolean(),
    available: z.boolean(),
    upgradeRequired: z.catch(z.optional(z.boolean()), undefined),
    error: z.catch(z.optional(error), undefined),
  })
  .check(z.overwrite(omitUndefined));
const remoteForwardsChangedSchema = z
  .object({ ...snapshot, hubId: hubIdSchema, stopped: z.optional(boundedList(remoteForwardStopSchema, limits.maxForwards)) })
  .check(z.overwrite(omitUndefined));

export type RemoteForwardMode = z.output<typeof mode>;
export type RemoteForwardError = z.output<typeof error>;
export type RemoteForward = z.output<typeof forward>;
export type RemoteUnrestoredForward = z.output<typeof unrestored>;
export type RemoteDisabledForward = z.output<typeof disabled>;
export type RemoteForwardOpenArgs = z.output<typeof remoteForwardOpenSchema>;
export type RemoteForwardSetArgs = z.output<typeof remoteForwardSetSchema>;
export type RemoteForwardStopArgs = z.output<typeof remoteForwardStopSchema>;
export type RemoteForwardResult = z.output<typeof remoteForwardResultSchema>;
export type RemoteForwardListResult = z.output<typeof remoteForwardListSchema>;
export type RemoteForwardsChangedEvent = z.output<typeof remoteForwardsChangedSchema>;

export const FORWARD_ENDPOINTS = {
  'forwards.open': {
    name: 'forwards.open',
    channel: 'desktop:forwards-open',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardOpenSchema,
    result: remoteForwardResultSchema,
    fallback: { ok: false, error: 'unavailable' } as RemoteForwardResult,
  },
  'forwards.set': {
    name: 'forwards.set',
    channel: 'desktop:forwards-set',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardSetSchema,
    result: remoteForwardResultSchema,
    fallback: { ok: false, error: 'unavailable' } as RemoteForwardResult,
  },
  'forwards.stop': {
    name: 'forwards.stop',
    channel: 'desktop:forwards-stop',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardStopSchema,
    result: booleanSchema,
    fallback: false,
  },
  'forwards.disable': {
    name: 'forwards.disable',
    channel: 'desktop:forwards-disable',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardStopSchema,
    result: booleanSchema,
    fallback: false,
  },
  'forwards.list': {
    name: 'forwards.list',
    channel: 'desktop:forwards-list',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: voidSchema,
    result: remoteForwardListSchema,
    fallback: { ok: false, available: false, rev: 0, forwards: [], error: 'unavailable' } as RemoteForwardListResult,
  },
  'forwards.changed': {
    name: 'forwards.changed',
    channel: 'desktop:forwards-changed',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: REMOTE_ONLY,
    params: remoteForwardsChangedSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
