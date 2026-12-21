// HTTP routes for hub diagnostics and on-demand machine log fetching.
import { defaultRedactor } from '#shared/lib/redact.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { Op, VERSION } from '#shared/proto/agentproto/index.ts';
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

function entryMachineId(e: DiagnosticEntry): string | undefined {
  if (e.channel === 'audit') return undefined;
  if (e.channel.startsWith('machine:')) return e.channel.slice('machine:'.length);
  return e.machineId;
}

function diagnosticsQuery(c: Ctx) {
  return {
    level: parseLevelParam(c.req.query('level')),
    since: parseIntParam(c.req.query('since'), 0, 0, Number.MAX_SAFE_INTEGER),
    limit: parseIntParam(c.req.query('limit'), 500, 1, 2000),
    q: c.req.query('q') || undefined,
  };
}

export function diagnosticRoutes(http: Http, d: DiagnosticRoutesDeps): void {
  const diagMeta = routeMeta({ owner: 'backend', operation: 'machines' });
  http.app.get('/api/diagnostics', diagMeta, (c) => {
    const channel = c.req.query('channel')?.trim() || undefined;
    return c.json({ build: VERSION, ...d.diagnostics.query({ channel, ...diagnosticsQuery(c) }) });
  });

  http.app.delete('/api/diagnostics', diagMeta, http.mutating('diagnostics.clear'), (c) => {
    d.diagnostics.clear();
    return c.json({ ok: true });
  });

  http.app.get('/api/m/:id/diagnostics', diagMeta, http.machine, (c) =>
    c.json(
      d.diagnostics.query({
        ...diagnosticsQuery(c),
        filter: (e) => e.channel !== 'audit' && e.source !== 'audit' && entryMachineId(e) === c.var.machine.id,
      }),
    ),
  );

  // On-demand remote machine log tail via agentproto Op.Logs (64 KiB cap, double-redacted).
  http.app.get('/api/m/:id/diagnostics/logs', diagMeta, http.machine, async (c) => {
    const m = c.var.machine;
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
      if (d.machines.get(m.id) !== m) throw forbidden();
      const logs = rep.logs ?? { sources: [], name: source ?? '', text: '', truncated: false };
      // Second pass of redaction on the hub side using hub-registered live secrets.
      const text = defaultRedactor.redactText(logs.text ?? '', { maxBytes: MAX_REMOTE_LOG_BYTES });
      return c.json({
        machineId: m.id,
        sources: Array.isArray(logs.sources)
          ? logs.sources.slice(0, 32).filter((s) => typeof s === 'string' && s.length <= 256 && defaultRedactor.redactLine(s) === s)
          : [],
        name: typeof logs.name === 'string' ? defaultRedactor.redactLine(logs.name, { maxChars: 256 }) : '',
        text,
        truncated: Boolean(logs.truncated),
      });
    } catch (e) {
      if (d.machines.get(m.id) !== m) throw forbidden();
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
