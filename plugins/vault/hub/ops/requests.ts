// Machine MCP request handling (op vault): while unlocked, list returns names
// and descriptions, and get/env return values directly after committing a
// durable access log record; while locked, get/env return vault_locked.
import { Fail } from '../../../../backend/kernel/fail.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
import {
  readLine,
  VaultTool,
  writeLine,
  type Header,
  type VaultProcess,
  type VaultRequest,
  type VaultResponse,
} from '../../../../backend/shared/proto/agentproto/index.ts';
import { released, Result, type Access } from '../accesslog.ts';
import { MAX_NAME, type Store } from '../store.ts';
import { commitRelease } from './access.ts';
import { clip, clipProcess, MAX_NAMES, within, type VaultHost } from './types.ts';

// Only these display hints may come from the requester. The authenticated
// machine and node-observed process chain come from the stream.
function caller(req: VaultRequest, process: VaultProcess[]) {
  return {
    ...(req.client ? { client: clip(req.client, 64) } : {}),
    ...(req.terminal ? { terminal: clip(req.terminal, 64) } : {}),
    ...(req.cwd ? { cwd: clip(req.cwd, 1024) } : {}),
    ...(process.length ? { process: clipProcess(process) } : {}),
  };
}

type RequestHost = Pick<VaultHost, 'stopped' | 'open' | 'record' | 'touch' | 'runLimits' | 'unlockGeneration'>;

const cancelled = (): VaultResponse => ({ ok: false, code: 'cancelled', error: 'the request was cancelled' });
const locked = (): VaultResponse => ({ ok: false, code: Result.VaultLocked, error: 'the vault is locked; unlock it in the UI' });

/** Serves an MCP server's request an agent relayed (op vault): the machine is
 * the stream's, the process chain the header's. */
export async function serveAgentRequest(host: RequestHost, machine: string, conn: AgentStream, h: Header): Promise<void> {
  const { stream, reader } = conn;
  const gone = new AbortController();
  try {
    await writeLine(stream, { ok: true });
    const req = await within(readLine<VaultRequest>(reader), 30_000);
    if (!req || typeof req !== 'object' || typeof req.tool !== 'string') return;
    // The MCP server going away (its stream closed) ends work early.
    void reader.chunk().then(
      () => gone.abort(),
      () => gone.abort(),
    );
    const resp = await handleAgentRequest(host, machine, req, h.process ?? [], gone.signal);
    if (!gone.signal.aborted) await within(writeLine(stream, resp), 10_000);
  } catch {
    // the stream broke
  } finally {
    gone.abort();
    closeStream(stream);
  }
}

/** Answers req of machine m and records it; values leave only once their
 * durable access record is written. */
export async function handleAgentRequest(
  host: RequestHost,
  m: string,
  req: VaultRequest,
  process: VaultProcess[],
  gone: AbortSignal,
): Promise<VaultResponse> {
  const names = (Array.isArray(req.names) ? req.names : []).slice(0, MAX_NAMES).map((n) => clip(String(n), MAX_NAME));
  const rec: Omit<Access, 'id'> = {
    time: formatRFC3339(new Date()),
    m,
    tool: clip(req.tool, 16),
    ...(names.length ? { names } : {}),
    ...caller(req, process),
    result: '',
  };
  const [resp, result, gen] = await answer(host, req, rec, gone);
  if (host.stopped()) return cancelled();
  if (released(result)) {
    if (gone.aborted && gen !== null && host.unlockGeneration() === gen) {
      rec.result = Result.Cancelled;
      await host.record(null, 'vault.access', rec);
      return cancelled();
    }
    rec.result = result;
    const outcome = await commitRelease(host, gen, null, 'vault.access', rec);
    if (outcome === 'vault_locked') return locked();
    if (outcome === 'log_failed')
      return { ok: false, code: Result.LogFailed, error: 'the access could not be recorded, so the values were not released' };
    if (gone.aborted || host.stopped()) return cancelled();
    host.touch();
    if (req.tool === VaultTool.Env) resp.run = host.runLimits();
    return resp;
  }
  rec.result = result;
  if (!(await host.record(null, 'vault.access', rec)))
    return { ok: false, code: Result.LogFailed, error: 'the access could not be recorded, so the values were not released' };
  return resp;
}

async function answer(
  host: RequestHost,
  req: VaultRequest,
  rec: Omit<Access, 'id'>,
  gone: AbortSignal,
): Promise<[VaultResponse, string, number | null]> {
  const refuse = (code: string, error: string): [VaultResponse, string, number | null] => [{ ok: false, code, error }, code, null];
  let s: Store;
  try {
    s = host.open();
  } catch (e) {
    return refuse('unavailable', (e as Error).message);
  }
  if (gone.aborted || host.stopped()) return [cancelled(), Result.Cancelled, null];
  if (req.tool === VaultTool.List) {
    const variables = s.list().map((i) => ({
      name: i.name,
      ...(i.description ? { description: i.description } : {}),
    }));
    return [{ ok: true, ...(variables.length ? { variables } : {}) }, Result.Listed, null];
  }
  const given = Array.isArray(req.names) ? req.names.map(String) : [];
  if (req.tool === VaultTool.Get) {
    if (given.length !== 1) return refuse('bad_request', 'get takes one name');
  } else if (req.tool === VaultTool.Env) {
    if (!given.length || given.length > MAX_NAMES) return refuse('bad_request', 'env takes 1 to 64 names');
  } else return refuse('bad_request', 'unknown tool');
  const names = [...new Set(given)];
  rec.names = names;
  for (const n of names) {
    if (!s.get(n)) return refuse('not_found', `no variable ${n}`);
  }
  const gen = host.unlockGeneration();
  if (s.status().locked || gen === null) return [locked(), Result.VaultLocked, null];
  const values: Record<string, string> = {};
  for (const n of names) {
    if (gone.aborted || host.stopped()) return [cancelled(), Result.Cancelled, null];
    try {
      values[n] = await s.value(n);
    } catch (e) {
      return refuse(e instanceof Fail ? e.code : 'failed', (e as Error).message);
    }
  }
  return [{ ok: true, values }, Result.Allowed, gen];
}
