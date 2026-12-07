// Desktop-managed local loopback port forwards to remote Hub machines IPC contract.

import {
  ALL_WINDOWS,
  booleanSchema,
  CONTRACT_LIMITS,
  fail,
  hasExactKeys,
  HUB_ID_RE,
  isPlainObject,
  ok,
  REMOTE_ONLY,
  SAFE_TAB_ID_RE,
  voidSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

/** Forward persistence mode matching P3a ('auto' idle-expires, 'manual' stays until stopped). */
export type RemoteForwardMode = 'auto' | 'manual';

/** Desktop-managed local loopback forward to a remote Hub's machine (PLAN.md §6.7). */
export interface RemoteForward {
  hubId: string;
  m: string;
  port: number;
  local: number;
  mode: RemoteForwardMode;
  label?: string;
  created: string;
  connections: number;
  suspended?: boolean;
}

/** A kept forward that is not made: why, and whether the host tries it again
 * by itself (`disconnected`: when the Hub is connected again). */
export interface RemoteUnrestoredForward {
  hubId: string;
  m: string;
  port: number;
  /** The local port it had, the only one it is made on again. */
  local: number;
  mode: RemoteForwardMode;
  label?: string;
  created: string;
  error: RemoteForwardError;
  attempts: number;
  retrying: boolean;
}

export interface RemoteForwardOpenArgs {
  m: string;
  port: number;
  local?: number;
  label?: string;
  mode?: RemoteForwardMode;
}

export interface RemoteForwardSetArgs {
  m: string;
  port: number;
  local?: number;
  label?: string | null;
  mode?: RemoteForwardMode;
}

export interface RemoteForwardStopArgs {
  m: string;
  port: number;
}

export type RemoteForwardError =
  'upgrade_required' | 'port_in_use' | 'too_many' | 'bad_request' | 'not_found' | 'disconnected' | 'revoked' | 'listen' | 'unavailable';

export type RemoteForwardResult = { ok: true; forward: RemoteForward } | { ok: false; error: RemoteForwardError; message?: string };

export interface RemoteForwardListResult {
  ok: boolean;
  available: boolean;
  rev: number;
  forwards: RemoteForward[];
  /** The kept forwards that are not made. */
  unrestored?: RemoteUnrestoredForward[];
  upgradeRequired?: boolean;
  error?: RemoteForwardError;
}

export interface RemoteForwardsChangedEvent {
  hubId: string;
  rev: number;
  forwards: RemoteForward[];
  unrestored?: RemoteUnrestoredForward[];
  stopped?: Array<{ m: string; port: number }>;
}

// ---- Schemas ----

const REMOTE_FORWARD_ERRORS: ReadonlySet<string> = new Set([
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
const FORWARD_OPEN_KEYS: ReadonlySet<string> = new Set(['m', 'port', 'local', 'label', 'mode']);
const FORWARD_SET_KEYS: ReadonlySet<string> = new Set(['m', 'port', 'local', 'label', 'mode']);

function decodeRemoteForward(raw: unknown): RemoteForward | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return undefined;
  if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return undefined;
  if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return undefined;
  if (typeof raw.local !== 'number' || !Number.isInteger(raw.local) || raw.local < 1 || raw.local > 65535) return undefined;
  if (raw.mode !== 'auto' && raw.mode !== 'manual') return undefined;
  if (typeof raw.created !== 'string' || raw.created.length > 64) return undefined;
  if (typeof raw.connections !== 'number' || !Number.isInteger(raw.connections) || raw.connections < 0) return undefined;
  const out: RemoteForward = {
    hubId: raw.hubId,
    m: raw.m,
    port: raw.port,
    local: raw.local,
    mode: raw.mode,
    created: raw.created,
    connections: raw.connections,
  };
  if (raw.label !== undefined) {
    if (typeof raw.label !== 'string' || raw.label.length > CONTRACT_LIMITS.maxForwardLabelLen) return undefined;
    out.label = raw.label;
  }
  if (raw.suspended !== undefined) {
    if (typeof raw.suspended !== 'boolean') return undefined;
    out.suspended = raw.suspended;
  }
  return out;
}

function decodeUnrestored(raw: unknown): RemoteUnrestoredForward[] | undefined {
  if (!Array.isArray(raw) || raw.length > CONTRACT_LIMITS.maxForwards) return undefined;
  const out: RemoteUnrestoredForward[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return undefined;
    // What a forward has, checked as one.
    const f = decodeRemoteForward({
      hubId: item.hubId,
      m: item.m,
      port: item.port,
      local: item.local,
      mode: item.mode,
      created: item.created,
      connections: 0,
      ...(item.label !== undefined ? { label: item.label } : {}),
    });
    if (!f) return undefined;
    if (typeof item.error !== 'string' || !REMOTE_FORWARD_ERRORS.has(item.error)) return undefined;
    if (typeof item.attempts !== 'number' || !Number.isInteger(item.attempts) || item.attempts < 0) return undefined;
    if (typeof item.retrying !== 'boolean') return undefined;
    out.push({
      hubId: f.hubId,
      m: f.m,
      port: f.port,
      local: f.local,
      mode: f.mode,
      ...(f.label !== undefined ? { label: f.label } : {}),
      created: f.created,
      error: item.error as RemoteForwardError,
      attempts: item.attempts,
      retrying: item.retrying,
    });
  }
  return out;
}

const remoteForwardOpenSchema: Schema<RemoteForwardOpenArgs> = {
  description: 'open remote loopback port forward',
  limits: { maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen, maxLabelLen: CONTRACT_LIMITS.maxForwardLabelLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!FORWARD_OPEN_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return fail('invalid machine');
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return fail('invalid port');
    const out: RemoteForwardOpenArgs = { m: raw.m, port: raw.port };
    if (raw.local !== undefined) {
      if (typeof raw.local !== 'number' || !Number.isInteger(raw.local) || raw.local < 1024 || raw.local > 65535) {
        return fail('invalid local port');
      }
      out.local = raw.local;
    }
    if (raw.label !== undefined) {
      if (typeof raw.label !== 'string' || raw.label.length > CONTRACT_LIMITS.maxForwardLabelLen) return fail('invalid label');
      out.label = raw.label;
    }
    if (raw.mode !== undefined) {
      if (raw.mode !== 'auto' && raw.mode !== 'manual') return fail('invalid mode');
      out.mode = raw.mode;
    }
    return ok(out);
  },
};

const remoteForwardSetSchema: Schema<RemoteForwardSetArgs> = {
  description: 'update remote loopback port forward',
  limits: { maxMachineIdLen: CONTRACT_LIMITS.maxMachineIdLen, maxLabelLen: CONTRACT_LIMITS.maxForwardLabelLen },
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    for (const k of Object.keys(raw)) {
      if (!FORWARD_SET_KEYS.has(k)) return fail('unexpected key');
    }
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return fail('invalid machine');
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return fail('invalid port');
    const out: RemoteForwardSetArgs = { m: raw.m, port: raw.port };
    if (raw.local !== undefined) {
      if (typeof raw.local !== 'number' || !Number.isInteger(raw.local) || raw.local < 1024 || raw.local > 65535) {
        return fail('invalid local port');
      }
      out.local = raw.local;
    }
    if ('label' in raw) {
      if (raw.label !== null && (typeof raw.label !== 'string' || raw.label.length > CONTRACT_LIMITS.maxForwardLabelLen)) {
        return fail('invalid label');
      }
      out.label = raw.label;
    }
    if (raw.mode !== undefined) {
      if (raw.mode !== 'auto' && raw.mode !== 'manual') return fail('invalid mode');
      out.mode = raw.mode;
    }
    return ok(out);
  },
};

const remoteForwardStopSchema: Schema<RemoteForwardStopArgs> = {
  description: 'stop remote loopback port forward',
  decode(raw) {
    if (!hasExactKeys(raw, ['m', 'port'])) return fail('expected {m, port}');
    if (typeof raw.m !== 'string' || !SAFE_TAB_ID_RE.test(raw.m)) return fail('invalid machine');
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return fail('invalid port');
    return ok({ m: raw.m, port: raw.port });
  },
};

const remoteForwardResultSchema: Schema<RemoteForwardResult> = {
  description: 'remote loopback forward operation result',
  decode(raw) {
    if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') return fail('invalid forward result');
    if (raw.ok) {
      const forward = decodeRemoteForward(raw.forward);
      return forward ? ok({ ok: true, forward }) : fail('invalid forward');
    }
    if (typeof raw.error !== 'string' || !REMOTE_FORWARD_ERRORS.has(raw.error)) return fail('invalid forward error');
    const out: Extract<RemoteForwardResult, { ok: false }> = { ok: false, error: raw.error as RemoteForwardError };
    if (typeof raw.message === 'string') out.message = raw.message.slice(0, CONTRACT_LIMITS.maxHubErrorLen);
    return ok(out);
  },
};

const remoteForwardListSchema: Schema<RemoteForwardListResult> = {
  description: 'remote loopback forward list result',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.ok !== 'boolean' || typeof raw.available !== 'boolean') return fail('invalid flags');
    if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev) || raw.rev < 0) return fail('invalid rev');
    if (!Array.isArray(raw.forwards) || raw.forwards.length > CONTRACT_LIMITS.maxForwards) return fail('invalid forwards array');
    const forwards: RemoteForward[] = [];
    for (const item of raw.forwards) {
      const fw = decodeRemoteForward(item);
      if (!fw) return fail('invalid forward item');
      forwards.push(fw);
    }
    const out: RemoteForwardListResult = { ok: raw.ok, available: raw.available, rev: raw.rev, forwards };
    if (raw.unrestored !== undefined) {
      const unrestored = decodeUnrestored(raw.unrestored);
      if (!unrestored) return fail('invalid unrestored array');
      out.unrestored = unrestored;
    }
    if (typeof raw.upgradeRequired === 'boolean') out.upgradeRequired = raw.upgradeRequired;
    if (typeof raw.error === 'string' && REMOTE_FORWARD_ERRORS.has(raw.error)) out.error = raw.error as RemoteForwardError;
    return ok(out);
  },
};

const remoteForwardsChangedSchema: Schema<RemoteForwardsChangedEvent> = {
  description: 'remote loopback forwards changed event',
  decode(raw) {
    if (!isPlainObject(raw)) return fail('expected object');
    if (typeof raw.hubId !== 'string' || !HUB_ID_RE.test(raw.hubId)) return fail('invalid hubId');
    if (typeof raw.rev !== 'number' || !Number.isInteger(raw.rev) || raw.rev < 0) return fail('invalid rev');
    if (!Array.isArray(raw.forwards) || raw.forwards.length > CONTRACT_LIMITS.maxForwards) return fail('invalid forwards array');
    const forwards: RemoteForward[] = [];
    for (const item of raw.forwards) {
      const fw = decodeRemoteForward(item);
      if (!fw) return fail('invalid forward item');
      forwards.push(fw);
    }
    const out: RemoteForwardsChangedEvent = { hubId: raw.hubId, rev: raw.rev, forwards };
    if (raw.unrestored !== undefined) {
      const unrestored = decodeUnrestored(raw.unrestored);
      if (!unrestored) return fail('invalid unrestored array');
      out.unrestored = unrestored;
    }
    if (raw.stopped !== undefined) {
      if (!Array.isArray(raw.stopped) || raw.stopped.length > CONTRACT_LIMITS.maxForwards) return fail('invalid stopped array');
      const stopped: Array<{ m: string; port: number }> = [];
      for (const s of raw.stopped) {
        if (!hasExactKeys(s, ['m', 'port']) || typeof s.m !== 'string' || !SAFE_TAB_ID_RE.test(s.m)) return fail('invalid stopped item');
        if (typeof s.port !== 'number' || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535) return fail('invalid stopped port');
        stopped.push({ m: s.m, port: s.port });
      }
      out.stopped = stopped;
    }
    return ok(out);
  },
};

// ---- Endpoints ----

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
