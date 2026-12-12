// Desktop shell bounded diagnostics IPC contract (desktop/src/diagnostics.ts).
// Available even when the local or remote hub is offline or crash-looping so
// the Output panel can always surface shell, hublink, forward, and renderer
// crash diagnostics.

import {
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  CONTRACT_LIMITS,
  CONTROL_CHARS,
  fail,
  isPlainObject,
  MAIN_ONLY,
  ok,
  voidSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

export type ShellDiagnosticLevel = 'info' | 'warn' | 'error';

export interface ShellDiagnosticEntry {
  seq: number;
  at: string;
  channel: string;
  level: ShellDiagnosticLevel;
  code?: string;
  message: string;
  detail?: string;
}

const LEVELS: ReadonlySet<string> = new Set(['info', 'warn', 'error']);
const ENTRY_KEYS: ReadonlySet<string> = new Set(['seq', 'at', 'channel', 'level', 'code', 'message', 'detail']);

const shellDiagnosticEntrySchema: Schema<ShellDiagnosticEntry> = {
  description: 'desktop shell diagnostic entry',
  limits: {
    maxChannelLen: CONTRACT_LIMITS.maxDiagnosticChannelLen,
    maxCodeLen: CONTRACT_LIMITS.maxDiagnosticCodeLen,
    maxMessageLen: CONTRACT_LIMITS.maxDiagnosticMessageLen,
    maxDetailLen: CONTRACT_LIMITS.maxDiagnosticDetailLen,
  },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!ENTRY_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.seq !== 'number' || !Number.isInteger(raw.seq) || raw.seq < 0) return fail('invalid seq');
    if (typeof raw.at !== 'string' || !raw.at || raw.at.length > 64 || CONTROL_CHARS.test(raw.at)) return fail('invalid at');
    if (
      typeof raw.channel !== 'string' ||
      !raw.channel ||
      raw.channel.length > CONTRACT_LIMITS.maxDiagnosticChannelLen ||
      CONTROL_CHARS.test(raw.channel)
    ) {
      return fail('invalid channel');
    }
    if (typeof raw.level !== 'string' || !LEVELS.has(raw.level)) return fail('invalid level');
    if (typeof raw.message !== 'string' || raw.message.length > CONTRACT_LIMITS.maxDiagnosticMessageLen) {
      return fail('invalid message');
    }
    const out: ShellDiagnosticEntry = {
      seq: raw.seq,
      at: raw.at,
      channel: raw.channel,
      level: raw.level as ShellDiagnosticLevel,
      message: raw.message,
    };
    if (raw.code !== undefined) {
      if (typeof raw.code !== 'string' || raw.code.length > CONTRACT_LIMITS.maxDiagnosticCodeLen || CONTROL_CHARS.test(raw.code)) {
        return fail('invalid code');
      }
      if (raw.code) out.code = raw.code;
    }
    if (raw.detail !== undefined) {
      if (typeof raw.detail !== 'string' || raw.detail.length > CONTRACT_LIMITS.maxDiagnosticDetailLen) {
        return fail('invalid detail');
      }
      if (raw.detail) out.detail = raw.detail;
    }
    return ok(out);
  },
};

const shellDiagnosticListSchema: Schema<ShellDiagnosticEntry[]> = {
  description: 'desktop shell diagnostic entry list',
  limits: { maxItems: CONTRACT_LIMITS.maxDiagnosticEntries },
  decode(raw) {
    if (!Array.isArray(raw) || raw.length > CONTRACT_LIMITS.maxDiagnosticEntries) return fail('expected diagnostic entry list');
    const out: ShellDiagnosticEntry[] = [];
    for (const item of raw) {
      const dec = shellDiagnosticEntrySchema.decode(item);
      if (!dec.ok) return dec;
      out.push(dec.value);
    }
    return ok(out);
  },
};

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
  'diagnostics.entry': {
    name: 'diagnostics.entry',
    channel: 'desktop:diagnostics-entry',
    kind: 'event',
    windows: ALL_WINDOWS,
    modes: ALL_MODES,
    params: shellDiagnosticEntrySchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
