// The hub's side of features' protocols (#shared/proto/protocol.ts):
// calling an action of a feature on a machine's agent.
import { MAX_BODY, MAX_INLINE, Op, readBody, type Header } from '#shared/proto/agentproto/index.ts';
import type { Action, Protocol, ResultOf } from '#shared/proto/protocol.ts';
import type { z } from 'zod';
import { Fail } from './fail.ts';
import type { Machine } from './machines/machine.ts';
import { AgentError, closeStream, replyTimeoutMs, type AgentStream } from './machines/transport/session.ts';

/** The status a failure of an agent action answers with: offline 409,
 * transport 502, not_found 404, any other code 400. */
export function statusOf(code: string): number {
  switch (code) {
    case 'plugin_not_installed':
    case 'offline':
      return 409;
    case 'transport':
      return 502;
    case 'not_found':
      return 404;
  }
  return 400;
}

/** The Fail of an agent's refusal (its code, text and detail). */
export const agentFail = (code: string, message: string, detail?: string): Fail =>
  new Fail(code || 'failed', statusOf(code || 'failed'), message || code, { detail });

/** A failure the agent answered keeps its code; anything else is the
 * transport's. */
function failOf(e: unknown): Fail {
  if (e instanceof Fail) return e;
  if (e instanceof AgentError && e.reply && !e.reply.ok) {
    return agentFail(e.reply.code ?? '', e.reply.error ?? '', e.reply.detail);
  }
  if (e instanceof Error && e.name === 'AbortError') throw e;
  return new Fail('transport', 502, e instanceof Error ? e.message : String(e));
}

export interface CallOptions {
  taskTrace?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Runs action of proto on m's agent and returns its result and the stream
 * after the reply (a streaming action's bytes follow there). The stream is
 * closed when signal ends, also after the reply; whoever goes on with it
 * closes it (closeStream). Fails with the agent's code, offline without a
 * session, transport when the stream breaks, too_large for params over
 * MAX_BODY, invalid_result for a result that does not match the action. */
export async function open<P extends Protocol, K extends keyof P['actions'] & string>(
  m: Machine,
  proto: P,
  action: K,
  params: z.input<P['actions'][K]['params']>,
  opts: CallOptions = {},
): Promise<{ result: ResultOf<P['actions'][K]>; conn: AgentStream }> {
  const def: Action = proto.actions[action];
  const h: Header = { op: Op.Plugin, plugin: proto.id, action };
  if (def.transfer) h.transfer = def.transfer;
  if (proto.packageDigest) h.digest = proto.packageDigest;
  if (opts.taskTrace) h.task_trace = opts.taskTrace;
  let body: Uint8Array | undefined;
  const encoded = Buffer.from(JSON.stringify(def.params.parse(params)));
  if (encoded.length > MAX_BODY) throw new Fail('too_large', 400, `params of ${encoded.length} bytes`);
  if (def.transfer === 'service') {
    h.service_start = JSON.parse(encoded.toString('utf8')).start !== false;
  } else if (encoded.length > MAX_INLINE) {
    h.params_length = encoded.length;
    body = encoded;
  } else h.params = JSON.parse(encoded.toString('utf8'));

  let conn: AgentStream;
  let raw: unknown;
  try {
    // Pin package admission and execution to one transport. A transparent
    // reconnect or QUIC handoff must negotiate its own inventory.
    const transport = m.live?.();
    const selected = proto.packageDigest ?? transport?.packages?.serviceDigest?.(proto.id);
    const session = selected ? transport : undefined;
    if (session) {
      await session.packages.ready(proto.id, selected!, opts.signal);
      if (session.retired.aborted || m.live() !== session) throw new Fail('offline', 409);
    }
    const r = await (session ?? m).open(h, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? def.timeoutMs, body });
    conn = r.conn;
    raw = r.reply.plugin;
    // The stream ends with the caller's signal, also after the reply.
    const st = conn.stream;
    const onAbort = () => st.destroy();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    st.once('close', () => opts.signal?.removeEventListener('abort', onAbort));
    if (r.reply.plugin_length && r.reply.plugin_length > 0) {
      // A result too large for the line comes as its reply did: within the
      // caller's bound, else the session's.
      const timer = setTimeout(() => st.destroy(new Error('no result in time')), opts.timeoutMs ?? def.timeoutMs ?? replyTimeoutMs);
      try {
        raw = await readBody(conn.reader, r.reply.plugin_length);
      } catch (e) {
        conn.reader.release();
        closeStream(st);
        if (opts.signal?.aborted) throw opts.signal.reason;
        throw e;
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (e) {
    throw failOf(e);
  }
  // An action without a result (none in the reply) parses as {}; null is
  // a result of its own.
  const parsed = def.result.safeParse(raw === undefined ? {} : raw);
  if (!parsed.success) {
    conn.reader.release();
    closeStream(conn.stream);
    throw new Fail('invalid_result', 502, `${proto.id}.${action}: ${parsed.error.message}`);
  }
  return { result: parsed.data as ResultOf<P['actions'][K]>, conn };
}

export type MachineCall<M> = <P extends Protocol, K extends keyof P['actions'] & string>(
  m: M,
  proto: P,
  action: K,
  params: z.input<P['actions'][K]['params']>,
  opts?: CallOptions,
) => Promise<ResultOf<P['actions'][K]>>;

/** Runs a non-streaming action and returns its result. */
export const call: MachineCall<Machine> = async (m, proto, action, params, opts = {}) => {
  const { result, conn } = await open(m, proto, action, params, opts);
  conn.reader.release();
  closeStream(conn.stream);
  return result;
};
