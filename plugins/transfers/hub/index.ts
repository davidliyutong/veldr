// Always-on file access for previews, transfers and terminal drops.
// A file or download fails with plain text for the browser. A listing or
// an upload returns the structured error read by the renderer.
import { posix } from 'node:path';
import { createMiddleware } from '../../../backend/shared/vendor/honoFactory.ts';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { Op, type Reply, type Stat } from '../../../backend/shared/proto/agentproto/index.ts';
import { defineFeature, type FeatureContext } from '../../../backend/kernel/feature.ts';
import { ERROR_CODE_HEADER, Fail, failOf } from '../../../backend/kernel/fail.ts';
import { HubFileAction } from '../../../backend/kernel/access/hubstate.ts';
import { jsonBody } from '../../../backend/kernel/http/app.ts';
import { agentBody, sendChunks, type Transfer } from '../../../backend/kernel/http/body.ts';
import { breakableResponse } from '../../../backend/kernel/http/breakable.ts';
import { FILE_CSP } from '../../../backend/kernel/http/content.ts';
import type { Ctx, Env } from '../../../backend/kernel/http/env.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';
import { AgentError } from '../../../backend/kernel/machines/transport/session.ts';
import { Downloads, DownloadCode, type Download } from './downloads.ts';
import { archiveName, downloadPaths, uploadTarget } from './names.ts';
import { MAX_UPLOAD, ERROR_CODES } from '../../files/protocol.ts';
import { WS_EVENTS } from '../protocol.ts';
import { TransferFail, attachment, failCode, serveFile, serveFileDirect } from './serve.ts';
import { UPLOAD_ID_RE, parseResumableMeta, uploadFailure, contentLength } from '../../../backend/kernel/http/upload.ts';
import { BULK_STREAM_WINDOW, copyFile, statStatus, checkTransferPaths } from '../../../backend/kernel/http/fileCopy.ts';

/** How long a stat or a listing may take (a machine that does not answer). */
const STAT_MS = 20_000;
/** Bounds the JSON of a change. */
const MAX_BODY = 1 << 20;
const noStore = (c: Ctx) => c.header('Cache-Control', 'no-store');
const queryOf = (c: Ctx) => new URL(c.req.url).searchParams;

/** A listing's failure: the agent's code (not_found, denied…) and text
 * with the status of a stat's failure, not_dir for a path that is there
 * but no folder (the agent says not_found for any ENOTDIR), the machine's
 * own failure (offline) as it is, transport for a machine that did not
 * answer. */
async function listFailure(m: Machine, path: string, e: unknown, signal: AbortSignal): Promise<Fail> {
  if (e instanceof Fail) return e;
  const text = (e as Error).message;
  if (!(e instanceof AgentError && e.reply)) return new Fail('transport', 502, text);
  if (e.reply.code === 'not_found' && path) {
    const st = await statOf(m, path, signal).catch(() => undefined);
    if (st && !st.is_dir) return new Fail('not_dir', 400, text);
  }
  return new Fail(e.reply.code || 'failed', statStatus(e), text, { detail: e.reply.detail });
}

/** Answers the failures of a route as plain text, which a browser tab
 * opened on it shows, with the code in ERROR_CODE_HEADER, which the UI
 * shows the text of (EditorPane readFailure, download.ts). */
const plainErrors = createMiddleware<Env>(async (c, next) => {
  await next();
  if (!c.error) return;
  const f = failOf(c.error);
  c.res = new Response(`${f.message}\n`, {
    status: f.status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      [ERROR_CODE_HEADER]: f.code,
    },
  });
});

/** The stat of path on m (fs.stat), within STAT_MS. */
async function statOf(m: Machine, path: string, signal: AbortSignal): Promise<Stat> {
  const rep = await m.request({ op: Op.FsStat, path }, { signal, timeoutMs: STAT_MS });
  if (!rep.stat) throw new Error('missing stat');
  return rep.stat;
}

export interface FileTransfersOptions {
  /** The time uploads are named with. */
  now?: () => Date;
  /** The downloads pages follow (a new one by default). */
  downloads?: Downloads;
  /** Maximum upload body size in bytes (default MAX_UPLOAD; injectable for tests). */
  maxUpload?: number;
  /** Notified after an upload writes a file on a machine. */
  onMutate?: (machineId: string, paths: readonly string[]) => void;
}

export const fileTransfersFeature = (o: FileTransfersOptions = {}) =>
  defineFeature({
    id: 'transfers',
    operation: 'files',
    toggle: false,
    audit: 'file',
    wsEvents: WS_EVENTS,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const downloads = o.downloads ?? new Downloads();
      const now = o.now ?? (() => new Date());
      const maxUpload = o.maxUpload ?? MAX_UPLOAD;

      // Download updates belong to the page following them.
      ctx.pages.onOpen((p) => () => downloads.forget(p));
      ctx.pages.on('download.watch', (p, m) => {
        if (Array.isArray(m.ids))
          downloads.watch(
            p,
            m.ids.filter((id): id is string => typeof id === 'string'),
          );
      });
      ctx.pages.on('download.cancel', (p, m) => {
        if (typeof m.id === 'string' && downloads.cancel(p, m.id)) ctx.audit.log(p.who, 'file.download.cancel', { id: m.id });
      });

      const one = ctx.route('/api/m/:id');

      // A file, with ranges so that videos seek without downloading
      // everything; as an attachment with download=1. Plain GET requests
      // without Range/If-None-Match open Op.FsRead directly in a single
      // remote round-trip (the reply carries stat before the body).
      one.get('/file', plainErrors, async (c) => {
        const q = queryOf(c);
        const path = q.get('path') ?? '';
        if (!path) throw new Fail('bad_request', 400, 'path required');
        checkTransferPaths(ctx, c, c.var.machine, HubFileAction.Read, [path]);
        const signal = c.req.raw.signal;
        const maxRaw = q.get('max_size');
        const maxNum = maxRaw !== null && /^\d+$/.test(maxRaw) ? Number(maxRaw) : undefined;
        const maxSize = maxNum !== undefined && Number.isSafeInteger(maxNum) && maxNum < Number.MAX_SAFE_INTEGER ? maxNum : undefined;
        const dl = q.get('download') === '1';
        if (
          c.req.method === 'GET' &&
          !c.req.raw.headers.get('Range') &&
          !c.req.raw.headers.get('If-None-Match') &&
          !c.req.raw.headers.get('If-Range')
        ) {
          return serveFileDirect(c.var.machine, path, dl, maxSize, { request: signal }, statStatus);
        }
        let st: Stat;
        try {
          st = await statOf(c.var.machine, path, signal);
        } catch (e) {
          throw new Fail('stat', statStatus(e), (e as Error).message);
        }
        if (st.is_dir) throw new Fail('is_dir', 400, 'is a directory');
        if (maxSize !== undefined && st.size > maxSize) throw new Fail('too_large', 413, 'file too large');
        return serveFile(c.var.machine, c.req.raw, st, dl, { request: signal }, maxSize);
      });

      // A directory: its stat and entries (an empty list for an empty one).
      one.get('/list', async (c) => {
        const path = queryOf(c).get('path') ?? '';
        checkTransferPaths(ctx, c, c.var.machine, HubFileAction.Read, [path]);
        let rep: Reply;
        try {
          rep = await c.var.machine.request({ op: Op.FsList, ...(path ? { path } : {}) }, { signal: c.req.raw.signal, timeoutMs: STAT_MS });
          if (!rep.stat) throw new Error('missing stat');
        } catch (e) {
          throw await listFailure(c.var.machine, path, e, c.req.raw.signal);
        }
        noStore(c);
        return c.json({ dir: rep.stat, entries: rep.entries ?? [] });
      });

      // Writes the body to a file on the machine: dropped files and pasted
      // images handed to agents (names.ts uploadTarget). Supports resumable
      // leased uploads (uploadId/offset) and earlyReply early-stop on ENOSPC.
      one.post('/upload', async (c) => {
        const m = c.var.machine;
        const uploadDir = m.state().info?.upload_dir;
        if (!uploadDir) throw new Fail('offline', 503, 'machine not connected');
        const q = queryOf(c);
        const meta = parseResumableMeta(q, c.req.raw.headers);
        if (meta.mode === 'overwrite') {
          throw new Fail('bad_request', 400, 'overwrite mode is not allowed on /upload');
        }
        let target;
        try {
          target = uploadTarget({ name: q.get('name') ?? '', dir: q.get('dir') ?? '', uploadId: meta.uploadId }, uploadDir, now());
        } catch (e) {
          throw new Fail('bad_request', 400, (e as Error).message);
        }
        checkTransferPaths(ctx, c, m, HubFileAction.Upload, [target.path, ...(q.get('dir') ? [q.get('dir')!] : [])]);
        const size = contentLength(c.req.raw);
        const offset = meta.offset ?? 0;
        ctx.audit.log(c.var.who, 'file.upload', {
          machine: m.id,
          path: target.path,
          size,
          ...(meta.uploadId ? { uploadId: meta.uploadId, offset } : {}),
        });
        if (size > maxUpload || (size >= 0 && offset + size > maxUpload)) {
          throw new Fail('too_large', 413, `more than ${maxUpload} bytes`);
        }
        if (meta.totalBytes !== undefined && meta.totalBytes > maxUpload) {
          throw new Fail('too_large', 413, `more than ${maxUpload} bytes`);
        }
        const remainingLimit = Math.max(0, maxUpload - offset);
        let rep: Reply;
        try {
          const { reply: init, conn } = await m.open(
            {
              op: Op.FsWrite,
              ...target,
              early_reply: true,
              ...(meta.uploadId ? { upload_id: meta.uploadId } : {}),
              ...(meta.offset !== undefined ? { offset: meta.offset } : {}),
              ...(meta.totalBytes !== undefined ? { total_bytes: meta.totalBytes } : {}),
              ...(meta.sourceFingerprint ? { source_fingerprint: meta.sourceFingerprint } : {}),
              ...(meta.mode ? { upload_mode: meta.mode } : {}),
              ...(meta.mtimeMs !== undefined ? { mtime_ms: meta.mtimeMs } : {}),
            },
            { signal: c.req.raw.signal },
          );
          if (offset > 0 && !init.upload) {
            conn.reader.release();
            conn.stream.destroy();
            throw new Fail('outdated', 409, "the machine's node does not support resumable uploads");
          }
          rep = await sendChunks(conn, c.req.raw, remainingLimit, { earlyReply: true });
        } catch (e) {
          if (e instanceof Fail) throw e;
          if (e instanceof AgentError && e.reply) throw uploadFailure(e.reply, false);
          throw new Fail('transport', 502, (e as Error).message);
        }
        if (!rep.ok) throw uploadFailure(rep, false);
        o.onMutate?.(m.id, [rep.stat?.path ?? target.path]);
        noStore(c);
        return c.json(rep.stat ?? null);
      });

      // Queries persisted byte offset and lease expiry of a resumable upload.
      one.get('/uploads/:uploadId', async (c) => {
        const uploadId = c.req.param('uploadId') ?? '';
        if (!UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_request', 400, 'invalid uploadId');
        let rep: Reply;
        try {
          rep = await c.var.machine.request(
            { op: Op.FsWrite, action: 'query', upload_id: uploadId },
            { signal: c.req.raw.signal, timeoutMs: STAT_MS },
          );
        } catch (e) {
          if (e instanceof Fail) throw e;
          if (e instanceof AgentError && e.reply) {
            const code = e.reply.code;
            if (!code || code === 'not_found' || code === 'bad_params') {
              throw new Fail('not_found', 404, e.reply.error ?? 'upload not found');
            }
            throw new Fail(code, 502, e.reply.error ?? e.message, { detail: e.reply.detail });
          }
          throw new Fail('transport', 502, (e as Error).message);
        }
        if (!rep.upload) throw new Fail('not_found', 404, 'upload not found');
        noStore(c);
        return c.json({
          uploadId: rep.upload.upload_id,
          offset: rep.upload.offset,
          totalBytes: rep.upload.total_bytes,
          leaseExpiresAt: rep.upload.lease_expires_at,
        });
      });

      // Explicitly aborts and immediately deletes a resumable upload's staged file.
      one.delete('/uploads/:uploadId', async (c) => {
        const uploadId = c.req.param('uploadId') ?? '';
        if (!UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_request', 400, 'invalid uploadId');
        ctx.audit.log(c.var.who, 'file.upload.abort', { machine: c.var.machine.id, uploadId });
        try {
          await c.var.machine.request(
            { op: Op.FsWrite, action: 'abort', upload_id: uploadId },
            { signal: c.req.raw.signal, timeoutMs: STAT_MS },
          );
        } catch (e) {
          if (e instanceof Fail) throw e;
          if (!(e instanceof AgentError)) throw new Fail('transport', 502, (e as Error).message);
        }
        noStore(c);
        return c.json({ removed: true });
      });

      // Copies a file directly between two machines on the hub: opens
      // Op.FsRead on the source machine (optionally from offset) and streams
      // chunks straight into Op.FsWrite on this machine (same exclusive naming
      // as /upload), reporting NDJSON progress and supporting resumable leases.
      one.post(
        '/copy-from',

        jsonBody(
          z.object({
            from: z.string().min(1),
            path: z.string().min(1),
            name: z.string().optional(),
            dir: z.string().optional(),
            uploadId: z.string().regex(UPLOAD_ID_RE).optional(),
            offset: z.number().int().min(0).optional(),
            sourceFingerprint: z.string().max(256).optional(),
          }),
          { limit: MAX_BODY },
        ),
        async (c) => {
          const m = c.var.machine;
          const uploadDir = m.state().info?.upload_dir;
          if (!uploadDir) throw new Fail('offline', 503, 'machine not connected');
          const { from, path: fromPath, name, dir, uploadId, offset = 0, sourceFingerprint } = c.req.valid('json');
          let target;
          try {
            target = uploadTarget({ name: name || posix.basename(fromPath), dir: dir ?? '', uploadId }, uploadDir, now());
          } catch (e) {
            throw new Fail('bad_request', 400, (e as Error).message);
          }
          checkTransferPaths(ctx, c, m, HubFileAction.Upload, [target.path, ...(dir ? [dir] : [])]);
          return copyFile(
            ctx,
            c,
            { from, fromPath, offset, maxUpload, uploadId, sourceFingerprint },
            async (opened, effectiveFp, options) => {
              ctx.audit.log(c.var.who, 'file.copy_from', {
                from: opened.src.id,
                fromPath,
                machine: m.id,
                path: target.path,
                size: opened.stat.size,
                ...(uploadId ? { uploadId, offset } : {}),
              });
              try {
                const { reply: init, conn } = await m.open(
                  {
                    op: Op.FsWrite,
                    ...target,
                    early_reply: true,
                    ...(uploadId ? { upload_id: uploadId, offset, total_bytes: opened.stat.size } : {}),
                    ...(effectiveFp ? { source_fingerprint: effectiveFp } : {}),
                    ...(offset > 0 ? { verify_prefix: true } : {}),
                  },
                  options,
                );
                return { conn, offset: init.upload?.offset, prefix: init.prefix_sha256 };
              } catch (e) {
                if (e instanceof Fail) throw e;
                if (e instanceof AgentError && e.reply) throw uploadFailure(e.reply, false);
                throw new Fail('transport', 502, (e as Error).message);
              }
            },
            (rep) => {
              if (!rep.ok) throw uploadFailure(rep, false);
              o.onMutate?.(m.id, [rep.stat?.path ?? target.path]);
              return { t: 'done', stat: rep.stat ?? null };
            },
          );
        },
      );

      // Saves files and directories of a machine in the browser: one file
      // as itself, anything else as a zip the agent makes while it is
      // downloaded (fs.archive). Followed before its machine is known, so
      // that the page hears of an unknown one as a failed download.
      ctx.route('/api/m').get('/:id/download', plainErrors, async (c) => {
        const tracked = downloads.track(queryOf(c).get('dl') ?? undefined, c.req.method, c.req.raw.signal);
        if (tracked === 'refused') throw new TransferFail(410, 'download cancelled', 'cancelled');
        const t: Followed = tracked ?? { request: c.req.raw.signal, signal: c.req.raw.signal };
        try {
          return await download(ctx, c, t);
        } catch (e) {
          t.fail?.(e instanceof Fail ? e.code : failCode(e));
          t.ended?.('broken');
          throw e;
        }
      });
    },
  });

/** A download as the handler serves it: its transfer, and what it asks of
 * the machine ends with signal. */
type Followed = Transfer & { readonly signal: AbortSignal; describe?: Download['describe'] };

async function download(ctx: FeatureContext, c: Ctx, t: Followed): Promise<Response> {
  const m = ctx.machines.get(c.req.param('id') ?? '');
  if (!m) throw new TransferFail(404, 'unknown machine', DownloadCode.NotFound);
  let paths: string[];
  try {
    paths = downloadPaths(queryOf(c).getAll('path'));
  } catch (e) {
    throw new TransferFail(400, (e as Error).message, DownloadCode.Invalid);
  }
  checkTransferPaths(ctx, c, m, HubFileAction.Download, paths);
  const head = c.req.method === 'HEAD'; // the page's check before a download
  if (!head) ctx.audit.log(c.var.who, 'file.download', { machine: m.id, paths });
  if (paths.length === 1) {
    let st: Stat;
    try {
      st = await statOf(m, paths[0], t.signal);
    } catch (e) {
      throw new TransferFail(404, (e as Error).message, failCode(e));
    }
    if (!st.is_dir) {
      t.describe?.(posix.basename(st.path ?? paths[0]), st.size);
      return serveFile(m, c.req.raw, st, true, t);
    }
  }
  const name = archiveName(paths);
  const headers = {
    'Content-Type': 'application/zip',
    'Content-Disposition': attachment(name),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': FILE_CSP,
  };
  if (head) {
    t.ended?.('complete');
    return new Response(null, { headers });
  }
  let body;
  try {
    const { conn } = await m.open({ op: Op.FsArchive, paths, chunked: true }, { signal: t.signal });
    conn.stream.growWindow?.(BULK_STREAM_WINDOW);
    body = agentBody(conn, 'chunked', t);
  } catch (e) {
    throw new TransferFail(404, (e as Error).message, failCode(e));
  }
  t.describe?.(name, -1);
  // The archive is complete only with the chunks' end marker: one that
  // breaks off fails in the browser too, never saved short.
  return breakableResponse(body, { headers });
}
