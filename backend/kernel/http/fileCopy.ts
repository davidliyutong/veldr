// Both file destinations use the same source authorization and prefix proof.
import { createHash } from 'node:crypto';
import { Op, type Reply, type Stat } from '../../shared/proto/agentproto/index.ts';
import type { Capabilities } from '../plugins/context.ts';
import { Fail } from '../fail.ts';
import { HubFileAction, isLocalHubPathDenied, protectedHubFile } from '../access/hubstate.ts';
import { pipeAgentChunks } from './body.ts';
import type { Ctx } from './env.ts';
import type { Machine } from '../machines/machine.ts';
import { AgentError, type AgentStream } from '../machines/transport/session.ts';

/** Expanded yamux receive window for bulk file/archive streams (4 MiB). */
export const BULK_STREAM_WINDOW = 4 << 20;

export function checkTransferPaths(
  ctx: Pick<Capabilities, 'settings' | 'audit' | 'machines'>,
  c: Ctx,
  machine: Machine,
  action: HubFileAction,
  paths: string[],
) {
  if (!isLocalHubPathDenied({ machine, action, paths, settingsPath: ctx.settings.path })) return;
  ctx.audit.log(c.var.who, 'denied.hub_file', {
    machine: machine.id,
    ...(action === HubFileAction.Download ? { paths } : { path: paths[0] }),
  });
  throw protectedHubFile();
}

/** The status of a failed stat of a file: 404 only when it is not there
 * (the editor offers to create a file that is not there), 403 without
 * permission, 502 when the machine did not answer or failed otherwise. */
export function statStatus(e: unknown): number {
  if (!(e instanceof AgentError) || !e.reply || e.reply.ok) return 502;
  const code = e.reply.code;
  return code === 'not_found' ? 404 : code === 'denied' ? 403 : 502;
}

/** How often a direct hub-side copy emits NDJSON progress lines (ms). */
const COPY_PROGRESS_MS = 150;

/** Bind the lease to the opened source identity. The prefix digest separately
 * detects modifications that preserve this metadata. */
function copySourceFingerprint(from: string, fromPath: string, st: Stat, clientFingerprint?: string): string {
  const ino = typeof st.ino === 'number' && Number.isFinite(st.ino) && st.ino >= 0 ? Math.trunc(st.ino) : '';
  const base = `copy:${from}:${st.path ?? fromPath}:${st.size}:${st.mtime}:${ino}`;
  const raw = clientFingerprint ? `${base}:${clientFingerprint}` : base;
  return raw.length <= 256 ? raw : `copy:${createHash('sha256').update(raw).digest('hex')}`;
}

// Hashing a large prefix can take longer than a normal stream handshake.
// Allow one minute plus one second per 16 MiB, always bounded by request cancellation.
function copyOptions(c: Ctx, offset: number) {
  return { signal: c.req.raw.signal, ...(offset > 0 ? { timeoutMs: 60_000 + Math.ceil(offset / (16 << 20)) * 1000 } : {}) };
}

/** Both copy routes must prove that the staged bytes are exactly the prefix
 * of the currently open source. Older nodes omit the digest, forcing a fresh copy. */
function verifiedDestination(
  conn: AgentStream,
  offset: number,
  actualOffset: number | undefined,
  source?: string,
  staged?: string,
): AgentStream {
  if (offset === 0 || (actualOffset === offset && source && /^[0-9a-f]{64}$/.test(source) && source === staged)) return conn;
  conn.reader.release();
  conn.stream.destroy();
  throw new Fail('upload_mismatch', 409, 'cannot verify staged file prefix');
}

/** Authorizes reading `fromPath` on source machine `from` and opens its
 * `Op.FsRead` stream before the hub commits to a 200 streaming response. */
async function openSourceFile(
  ctx: Pick<Capabilities, 'settings' | 'audit' | 'machines'>,
  c: Ctx,
  from: string,
  fromPath: string,
  maxSize: number,
  offset = 0,
): Promise<{ src: Machine; conn: AgentStream; stat: Stat; prefix?: string }> {
  const src = ctx.machines.get(from);
  if (!src) throw new Fail('not_found', 404, 'unknown machine');
  checkTransferPaths(ctx, c, src, HubFileAction.Read, [fromPath]);
  let reply: Reply;
  let conn: AgentStream;
  try {
    ({ reply, conn } = await src.open(
      {
        op: Op.FsRead,
        path: fromPath,
        offset,
        ...(offset > 0 ? { verify_prefix: true } : {}),
        length: Math.max(0, maxSize + 1 - offset),
        max_size: maxSize,
      },
      copyOptions(c, offset),
    ));
  } catch (e) {
    if (e instanceof Fail) throw e;
    if (e instanceof AgentError && e.reply) {
      if (e.reply.code === 'too_large') throw new Fail('too_large', 413, 'file too large');
      if (e.reply.code === 'is_dir' || e.reply.error?.includes('is a directory')) throw new Fail('is_dir', 400, 'is a directory');
      throw new Fail(e.reply.code || 'failed', statStatus(e), e.reply.error ?? (e as Error).message, { detail: e.reply.detail });
    }
    throw new Fail('transport', 502, (e as Error).message);
  }
  const st = reply.stat;
  if (!st) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('stat', 502, 'missing stat');
  }
  if (st.is_dir) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('is_dir', 400, 'is a directory');
  }
  if (st.size > maxSize) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('too_large', 413, 'file too large');
  }
  if (offset > st.size) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('offset_mismatch', 409, 'offset past source end');
  }
  if (offset > 0 && !reply.prefix_sha256) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('upload_mismatch', 409, 'source node cannot verify the prefix');
  }
  conn.stream.growWindow?.(BULK_STREAM_WINDOW);
  return { src, conn, stat: st, prefix: reply.prefix_sha256 };
}

/** Streams a hub-direct copy between `srcConn` and `dstConn` as NDJSON
 * progress events (`progress`, `sent`, `done`, or `error`). Aborting the HTTP
 * request or cancelling the response stream aborts both agent streams. */
function copyStreamResponse(
  srcConn: AgentStream,
  dstConn: AgentStream,
  remaining: number,
  total: number,
  baseOffset: number,
  limit: number,
  requestSignal: AbortSignal,
  onDone: (rep: Reply) => Record<string, unknown>,
): Response {
  const enc = new TextEncoder();
  const stop = new AbortController();
  const onReqAbort = () => stop.abort();
  if (requestSignal.aborted) stop.abort();
  else requestSignal.addEventListener('abort', onReqAbort, { once: true });

  let copying: Promise<void>;
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      let closed = false;
      const emit = (msg: Record<string, unknown>) => {
        if (closed || stop.signal.aborted) return;
        try {
          ctrl.enqueue(enc.encode(`${JSON.stringify(msg)}\n`));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          ctrl.close();
        } catch {
          // already closed
        }
      };
      let lastSent = -1;
      let lastAt = 0;
      copying = pipeAgentChunks(srcConn, dstConn, remaining, limit, {
        signal: stop.signal,
        earlyReply: true,
        onProgress(sent) {
          const combined = baseOffset + sent;
          const nowMs = Date.now();
          if (combined === total || nowMs - lastAt >= COPY_PROGRESS_MS) {
            lastSent = combined;
            lastAt = nowMs;
            emit({ t: 'progress', sent: combined, total });
          }
        },
        onSent() {
          if (lastSent !== total) emit({ t: 'progress', sent: total, total });
          emit({ t: 'sent', sent: total, total });
        },
      })
        .then((rep) => {
          const done = onDone(rep);
          emit(done);
        })
        .catch((e) => {
          if (stop.signal.aborted) return;
          const f = e instanceof Fail ? e : new Fail('transport', 502, (e as Error).message);
          emit({
            t: 'error',
            error: f.code,
            message: f.message,
            status: f.status,
            ...(f.detail ? { detail: f.detail } : {}),
          });
        })
        .finally(() => {
          requestSignal.removeEventListener('abort', onReqAbort);
          close();
        });
    },
    cancel() {
      stop.abort();
      return copying;
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** Own the source until the verified destination takes it. Either route may
 * fail while preparing its audit fields, opening the writer or checking the
 * lease. The stream owns both connections only after that handoff. */
export async function copyFile(
  ctx: Pick<Capabilities, 'settings' | 'audit' | 'machines'>,
  c: Ctx,
  source: { from: string; fromPath: string; offset: number; maxUpload: number; uploadId?: string; sourceFingerprint?: string },
  destination: (
    source: { src: Machine; stat: Stat },
    fingerprint: string | undefined,
    options: ReturnType<typeof copyOptions>,
  ) => Promise<{ conn: AgentStream; offset?: number; prefix?: string }>,
  done: (rep: Reply) => Record<string, unknown>,
): Promise<Response> {
  const { from, fromPath, offset, maxUpload, uploadId, sourceFingerprint } = source;
  const opened = await openSourceFile(ctx, c, from, fromPath, maxUpload, offset);
  try {
    const fingerprint = uploadId ? copySourceFingerprint(opened.src.id, fromPath, opened.stat, sourceFingerprint) : sourceFingerprint;
    const dst = await destination(opened, fingerprint, copyOptions(c, offset));
    const writer = verifiedDestination(dst.conn, offset, dst.offset, opened.prefix, dst.prefix);
    return copyStreamResponse(opened.conn, writer, opened.stat.size - offset, opened.stat.size, offset, maxUpload, c.req.raw.signal, done);
  } catch (error) {
    opened.conn.reader.release();
    opened.conn.stream.destroy();
    throw error;
  }
}
