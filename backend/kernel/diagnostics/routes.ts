// HTTP routes for hub diagnostics and on-demand machine log fetching.
// Security guardrails (SECURITY.md):
// - Global channels (hub, audit, feature:* without machineId) require hubLevel === 'admin'.
// - Machine channels (machine:<id>, entries with machineId) and remote Op.Logs
//   require Caller.machineLevel(id, 'machines') of at least 'operate' ('view' is
//   strictly forbidden, and deviceClass 'mobile' is always refused).
// - Remote Op.Logs reads are capped at 64 KiB and re-redacted on the hub side
//   after machine-side redaction (double redaction).
import { defaultRedactor } from '#shared/lib/redact.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { Op } from '#shared/proto/agentproto/index.ts';
import { atLeast, type Access } from '../access/index.ts';
import { Caller } from '../access/caller.ts';
import { Fail, forbidden } from '../fail.ts';
import { routeMeta, type Http } from '../http/app.ts';
import type { Ctx } from '../http/env.ts';
import type { Machines } from '../machines/manager.ts';
import { AgentError } from '../machines/transport/session.ts';
import type { DiagnosticEntry, DiagnosticHub, DiagnosticLevel } from './ring.ts';

/** Hard cap for on-demand remote log tail reads (AGENTS.md Rule 6). */
export const MAX_REMOTE_LOG_BYTES = 64 * 1024;
const REMOTE_LOG_TIMEOUT_MS = 10_000;

export interface DiagnosticRoutesDeps {
  diagnostics: DiagnosticHub;
  access: Access;
  machines: Machines;
}

function parseLevelParam(raw: string | undefined): DiagnosticLevel | DiagnosticLevel[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s): s is DiagnosticLevel => s === 'info' || s === 'warn' || s === 'error');
  if (parts.length === 0) return undefined;
  return parts.length === 1 ? parts[0] : parts;
}

function parseIntParam(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(Math.trunc(n), max));
}

function canOperateMachine(caller: Caller, machineId: string): boolean {
  const lvl = caller.machineLevel(machineId, 'machines');
  return atLeast(lvl, 'operate');
}

function entryMachineId(e: DiagnosticEntry): string | undefined {
  if (e.channel === 'audit') return undefined; // audit is always admin-only global
  if (e.channel.startsWith('machine:')) return e.channel.slice('machine:'.length);
  return e.machineId;
}

function buildAuthorizer(c: Ctx, access: Access) {
  const isAdmin = c.var.hubLevel === 'admin';
  const caller = new Caller(access, c.var.who, c.var.client, c.var.deviceClass);
  const canReadMachine = (machineId: string): boolean => canOperateMachine(caller, machineId);
  const canReadEntry = (e: DiagnosticEntry): boolean => {
    if (e.channel === 'audit' || e.source === 'audit') return isAdmin;
    const mid = entryMachineId(e);
    if (mid) return canReadMachine(mid);
    return isAdmin;
  };
  return { isAdmin, caller, canReadMachine, canReadEntry };
}

export function diagnosticRoutes(http: Http, d: DiagnosticRoutesDeps): void {
  const diagMeta = routeMeta({ owner: 'backend', operation: 'machines' });
  // Global + authorized machine diagnostic entries.
  http.app.get('/api/diagnostics', diagMeta, (c) => {
    if (c.var.deviceClass === 'mobile') {
      throw new Fail('device_class_denied', 403, 'operation not allowed for this device class');
    }
    const { isAdmin, canReadMachine, canReadEntry } = buildAuthorizer(c, d.access);
    const channel = c.req.query('channel')?.trim() || undefined;
    if (channel && channel !== 'all') {
      if (channel.startsWith('machine:')) {
        const mid = channel.slice('machine:'.length);
        if (!mid || !canReadMachine(mid)) throw forbidden();
      } else if (!isAdmin) {
        throw forbidden();
      }
    }

    const level = parseLevelParam(c.req.query('level'));
    const since = parseIntParam(c.req.query('since'), 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = parseIntParam(c.req.query('limit'), 500, 1, 2000);
    const q = c.req.query('q') || undefined;

    return c.json(
      d.diagnostics.query({
        channel,
        level,
        since,
        limit,
        q,
        filter: canReadEntry,
      }),
    );
  });

  // Admin-only clear of the hub diagnostic ring buffer.
  http.app.delete('/api/diagnostics', diagMeta, http.mutating('diagnostics.clear', {}, 'admin'), (c) => {
    if (c.var.hubLevel !== 'admin') throw forbidden();
    d.diagnostics.clear();
    return c.json({ ok: true });
  });

  // Machine-scoped diagnostic entries (accessible to tag-scoped operate/admin users
  // without requiring any global hub grant).
  http.app.get('/api/m/:id/diagnostics', diagMeta, http.machine, (c) => {
    if (c.var.deviceClass === 'mobile') {
      throw new Fail('device_class_denied', 403, 'operation not allowed for this device class');
    }
    const m = c.var.machine!;
    const caller = new Caller(d.access, c.var.who, c.var.client, c.var.deviceClass);
    if (!canOperateMachine(caller, m.id)) throw forbidden();

    const level = parseLevelParam(c.req.query('level'));
    const since = parseIntParam(c.req.query('since'), 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = parseIntParam(c.req.query('limit'), 500, 1, 2000);
    const q = c.req.query('q') || undefined;

    return c.json(
      d.diagnostics.query({
        level,
        since,
        limit,
        q,
        filter: (e) => e.channel !== 'audit' && e.source !== 'audit' && entryMachineId(e) === m.id,
      }),
    );
  });

  // On-demand remote machine log tail via agentproto Op.Logs (64 KiB cap, double-redacted).
  http.app.get('/api/m/:id/diagnostics/logs', diagMeta, http.machine, async (c) => {
    if (c.var.deviceClass === 'mobile') {
      throw new Fail('device_class_denied', 403, 'operation not allowed for this device class');
    }
    const m = c.var.machine!;
    const caller = new Caller(d.access, c.var.who, c.var.client, c.var.deviceClass);
    if (!canOperateMachine(caller, m.id)) throw forbidden();

    const source = c.req.query('source')?.trim() || undefined;
    const maxBytes = parseIntParam(c.req.query('max_bytes'), MAX_REMOTE_LOG_BYTES, 1024, MAX_REMOTE_LOG_BYTES);

    if (!m.connected) {
      throw new Fail('machine_offline', 503, `machine ${m.id} is offline`);
    }

    try {
      const rep = await m.request(
        {
          op: Op.Logs,
          ...(source ? { log: source } : {}),
          max_bytes: maxBytes,
        },
        { signal: c.req.raw.signal, timeoutMs: REMOTE_LOG_TIMEOUT_MS },
      );
      const logs = rep.logs ?? { sources: [], name: source ?? '', text: '', truncated: false };
      // Second pass of redaction on the hub side using hub-registered live secrets.
      const text = defaultRedactor.redactText(logs.text ?? '', { maxBytes: MAX_REMOTE_LOG_BYTES });
      return c.json({
        machineId: m.id,
        sources: Array.isArray(logs.sources) ? logs.sources : [],
        name: typeof logs.name === 'string' ? logs.name : '',
        text,
        truncated: Boolean(logs.truncated),
      });
    } catch (e) {
      if (e instanceof Fail) throw e;
      if (e instanceof AgentError) {
        const rep = e.reply;
        if (rep?.code === 'not_found') throw new Fail('not_found', 404, e.message);
        if (e.message.includes('unknown op')) {
          throw new Fail('unsupported', 501, 'machine node does not support remote logs');
        }
        const sys = classifySystemError(rep?.error ?? e);
        if (sys) throw new Fail(sys.code, sys.httpStatus, e.message, { detail: rep?.detail ?? e.message });
        throw new Fail('logs_failed', 502, e.message, { detail: rep?.detail ?? e.message });
      }
      const sys = classifySystemError(e);
      if (sys) throw new Fail(sys.code, sys.httpStatus, sys.rawMessage, { detail: sys.rawMessage });
      throw new Fail('logs_failed', 502, e instanceof Error ? e.message : String(e));
    }
  });
}
