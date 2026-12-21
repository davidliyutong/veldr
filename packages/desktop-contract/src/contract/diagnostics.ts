import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  CONTRACT_LIMITS,
  emptyAsAbsent,
  omitUndefined,
  text,
  plainText,
  integerSchema,
  boundedList,
  MAIN_ONLY,
  voidSchema,
} from './schema';

const catalogs = [
  'initial',
  'missing',
  'missing_with_partitions',
  'complete',
  'partial',
  'invalid',
  'unsupported',
  'oversized',
  'unreadable',
] as const;
const outcomes = [
  'blocked',
  'registration_changed',
  'directory_unverified',
  'catalog_changed',
  'directory_changed',
  'cleanup_failed',
  'removed',
] as const;

const partition = z.object({ catalog: z.enum(catalogs), outcome: z.enum(outcomes), count: z.int().check(z.gte(1)) });
export type PartitionEvidence = z.output<typeof partition>;
export function partitionEvidence(value: unknown) {
  return partition.safeParse(value).data;
}
const level = z.enum(['info', 'warn', 'error']);
const counter = z.int().check(z.gte(0));
const shellDiagnosticEntrySchema = z
  .strictObject({
    seq: integerSchema.check(z.gte(0)),
    at: plainText(64),
    channel: plainText(CONTRACT_LIMITS.maxDiagnosticChannelLen),
    level,
    message: text(CONTRACT_LIMITS.maxDiagnosticMessageLen),
    tickMs: z.optional(counter),
    evicted: z.optional(counter),
    partition: z.optional(partition),
    code: emptyAsAbsent(plainText(CONTRACT_LIMITS.maxDiagnosticCodeLen)),
    detail: emptyAsAbsent(text(CONTRACT_LIMITS.maxDiagnosticDetailLen)),
  })
  .check(
    z.refine((entry) => entry.partition === undefined || entry.channel === 'shell:hublink'),
    z.overwrite(omitUndefined),
  );
const shellDiagnosticListSchema = boundedList(shellDiagnosticEntrySchema, CONTRACT_LIMITS.maxDiagnosticEntries);
export type ShellDiagnosticEntry = z.output<typeof shellDiagnosticEntrySchema>;
export type ShellDiagnosticLevel = z.output<typeof level>;

export const DIAGNOSTIC_ENDPOINTS = {
  'diagnostics.list': {
    name: 'diagnostics.list',
    channel: 'desktop:diagnostics-list',
    kind: 'call',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: voidSchema,
    result: shellDiagnosticListSchema,
    fallback: [] as ShellDiagnosticEntry[],
  },
  'diagnostics.clear': {
    name: 'diagnostics.clear',
    channel: 'desktop:diagnostics-clear',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'diagnostics.cleared': {
    name: 'diagnostics.cleared',
    channel: 'desktop:diagnostics-cleared',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: counter,
  },
  'diagnostics.entry': {
    name: 'diagnostics.entry',
    channel: 'desktop:diagnostics-entry',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: shellDiagnosticEntrySchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
