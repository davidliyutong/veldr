// Files on the hub's side, in two features:
//
//   - the transfers (fileTransfersFeature), always on, which the previews,
//     the editor, dropped files and pasted images, VS Code's downloads and
//     the explorer use: GET /api/m/:id/file (a file, with ranges),
//     /download (one file as itself, anything else as a zip the agent makes
//     while it is downloaded, followed by the page's downloads panel over
//     /ws), /list (a directory) and POST /upload (into the machine's upload
//     directory or a directory chosen there);
//   - the file explorer (filesFeature, docs/features/28-file-explorer.md),
//     a feature the user can switch off: below /api/m/:id/p/files the
//     changes it makes, the stat it polls, what a selection holds
//     (Properties), saving an editor's text, uploads into its folders and
//     Reveal in Finder, each an action of its machine side (protocol.ts),
//     and its settings.
//
// A file and a download fail with plain text, which the editor shows and
// a browser tab opened on the URL displays; a listing and an upload fail
// as every route does, with the agent's code and its text, which the UI
// shows and matches (web/src/lib/paths.ts folderProblem).
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import { Op, type Reply, type Stat } from '#shared/proto/agentproto/index.ts';
import type { ParamsOf } from '#shared/proto/protocol.ts';
import { agentFail, open } from '#kernel/agent.ts';
import type { AuditFields } from '#kernel/audit.ts';
import { defineFeature, type FeatureContext } from '#kernel/feature.ts';
import { ERROR_CODE_HEADER, Fail, failOf, forbidden } from '#kernel/fail.ts';
import { assertLocalHubPathAllowed, HubFileAction, isLocalHubPathDenied, localHubReadDenier } from '#kernel/access/hubstate.ts';
import { jsonBody } from '#kernel/http/app.ts';
import { agentBody, pipeAgentChunks, sendChunks, type Transfer } from '#kernel/http/body.ts';
import { breakableResponse } from '#kernel/http/breakable.ts';
import { FILE_CSP } from '#kernel/http/content.ts';
import type { Ctx, Env } from '#kernel/http/env.ts';
import type { Machine } from '#kernel/machines/machine.ts';
import { AgentError, type AgentStream } from '#kernel/machines/transport/session.ts';
import { Downloads, DownloadCode, type Download } from './downloads.ts';
import { archiveName, downloadPaths, uploadTarget } from './names.ts';
import {
  CHANGES,
  MAX_FIND_LIMIT,
  MAX_STAT,
  MAX_UPLOAD,
  ERROR_CODES,
  MAX_USAGE_PATHS,
  MAX_WRITE,
  TRANSFERS_WS_EVENTS,
  WS_EVENTS,
  entry,
  filesProtocol,
  result,
  type Change,
  type Entry,
  type Result,
} from './protocol.ts';
import { TransferFail, attachment, failCode, serveFile, serveFileDirect } from './serve.ts';
import { excludeProblem, settings } from './settings.ts';
import { FileWatches, WatchUnsupported, type WatchMessage, type Watcher } from './watch.ts';
import { atLeast } from '#kernel/access/index.ts';
import type { Page } from '#kernel/pages.ts';

/** How long a stat or a listing may take (a machine that does not answer). */
const STAT_MS = 20_000;
/** Bounds the JSON of a change. */
const MAX_BODY = 1 << 20;
/** Bounds a save, its text sent and its answer. */
const WRITE_MS = 2 * 60_000;
/** Expanded yamux receive window for bulk file/archive streams (4 MiB). */
const BULK_STREAM_WINDOW = 4 << 20;

const noStore = (c: Ctx) => c.header('Cache-Control', 'no-store');
const queryOf = (c: Ctx) => new URL(c.req.url).searchParams;

/** Valid resumable upload token (URL-safe, no path separators). */
const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

type ResumableMeta = {
  uploadId?: string;
  offset?: number;
  totalBytes?: number;
  sourceFingerprint?: string;
  mtimeMs?: number;
  mode?: 'overwrite' | 'rename' | 'skip' | 'fail';
};

/** Parses optional resumable upload parameters from query params or X-Upload-* headers
 * (query params take precedence). */
function parseResumableMeta(q: URLSearchParams, headers: Headers): ResumableMeta {
  const pick = (qk: string, hk: string): string | null => q.get(qk) ?? headers.get(hk);
  const out: ResumableMeta = {};
  const uploadId = pick('uploadId', 'X-Upload-Id');
  if (uploadId !== null && uploadId !== '') {
    if (!UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_request', 400, 'invalid uploadId');
    out.uploadId = uploadId;
  }
  const offsetRaw = pick('offset', 'X-Upload-Offset');
  if (offsetRaw !== null && offsetRaw !== '') {
    const n = wholeNumber(offsetRaw);
    if (n === undefined) throw new Fail('bad_request', 400, 'invalid offset');
    out.offset = n;
  }
  const totalRaw = pick('totalBytes', 'X-Upload-Total');
  if (totalRaw !== null && totalRaw !== '') {
    const n = wholeNumber(totalRaw);
    if (n === undefined) throw new Fail('bad_request', 400, 'invalid totalBytes');
    out.totalBytes = n;
  }
  const fp = pick('sourceFingerprint', 'X-Upload-Fingerprint');
  if (fp !== null && fp !== '') {
    if (fp.length > 256 || /[\0\r\n]/.test(fp)) throw new Fail('bad_request', 400, 'invalid sourceFingerprint');
    out.sourceFingerprint = fp;
  }
  const mtimeRaw = pick('mtimeMs', 'X-Upload-Mtime');
  if (mtimeRaw !== null && mtimeRaw !== '') {
    const n = wholeNumber(mtimeRaw, true);
    if (n === undefined) throw new Fail('bad_request', 400, 'invalid mtimeMs');
    out.mtimeMs = n;
  }
  const mode = pick('mode', 'X-Upload-Mode');
  if (mode !== null && mode !== '') {
    if (mode !== 'overwrite' && mode !== 'rename' && mode !== 'skip' && mode !== 'fail') {
      throw new Fail('bad_request', 400, 'invalid mode');
    }
    out.mode = mode;
  }
  return out;
}

const UPLOAD_STATUS_BY_CODE: Record<string, number> = {
  too_large: 413,
  no_space: 507,
  offset_mismatch: 409,
  upload_mismatch: 409,
  busy: 409,
  incomplete: 409,
};

/** Maps a failed upload reply to its HTTP status and error code (507 for no_space,
 * 413 for too_large, 409 for offset_mismatch/upload_mismatch/busy/incomplete). */
function uploadFailure(rep: Reply, useAgentFail: boolean): Fail {
  const code = rep.code || 'failed';
  const msg = rep.error ?? '';
  switch (code) {
    case 'too_large':
      return new Fail('too_large', 413, msg || 'file too large');
    case 'no_space':
      return new Fail('no_space', 507, msg || 'no space left on device', { detail: rep.detail });
    case 'offset_mismatch':
    case 'upload_mismatch':
    case 'busy':
    case 'incomplete':
      return new Fail(code, 409, msg || code, { detail: rep.detail });
    default:
      return useAgentFail ? agentFail(code, msg, rep.detail) : new Fail(code, 502, msg, { detail: rep.detail });
  }
}

/** Remaps pre-reply errors from `open()` so upload-specific failures (e.g.
 * offset_mismatch, upload_mismatch, busy, no_space) carry HTTP 409/413/507
 * instead of agentFail's generic 400. */
function remapUploadFail(e: unknown): never {
  if (e instanceof Fail) {
    const status = UPLOAD_STATUS_BY_CODE[e.code];
    if (status !== undefined && e.status !== status) {
      throw new Fail(e.code, status, e.message, { detail: e.detail });
    }
    throw e;
  }
  if (e instanceof AgentError && e.reply) {
    throw uploadFailure(e.reply, true);
  }
  throw e;
}

/** A request's declared length, -1 when not known. */
function contentLength(req: Request): number {
  const h = req.headers.get('Content-Length');
  if (h !== null && /^\d+$/.test(h)) return Number(h);
  return req.body ? -1 : 0;
}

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

/** The status of a failed stat of a file: 404 only when it is not there
 * (the editor offers to create a file that is not there), 403 without
 * permission, 502 when the machine did not answer or failed otherwise. */
export function statStatus(e: unknown): number {
  if (!(e instanceof AgentError) || !e.reply || e.reply.ok) return 502;
  const code = e.reply.code;
  return code === 'not_found' ? 404 : code === 'denied' ? 403 : 502;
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
    wsEvents: TRANSFERS_WS_EVENTS,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const downloads = o.downloads ?? new Downloads();
      const now = o.now ?? (() => new Date());
      const maxUpload = o.maxUpload ?? MAX_UPLOAD;

      // The downloads a page follows; also a viewer's, who may download.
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
        if (
          isLocalHubPathDenied({
            machine: c.var.machine,
            level: c.var.level,
            action: HubFileAction.Read,
            paths: [path],
            settingsPath: ctx.settings.path,
          })
        ) {
          ctx.audit.log(c.var.who, 'denied.hub_file', { machine: c.var.machine.id, path });
          throw forbidden();
        }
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
        return serveFile(c.var.machine, c.req.raw, st, dl, { request: signal });
      });

      // A directory: its stat and entries (an empty list for an empty one).
      one.get('/list', async (c) => {
        const path = queryOf(c).get('path') ?? '';
        if (
          path &&
          isLocalHubPathDenied({
            machine: c.var.machine,
            level: c.var.level,
            action: HubFileAction.Read,
            paths: [path],
            settingsPath: ctx.settings.path,
          })
        ) {
          ctx.audit.log(c.var.who, 'denied.hub_file', { machine: c.var.machine.id, path });
          throw forbidden();
        }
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
      one.post('/upload', ctx.writable, async (c) => {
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
        if (
          isLocalHubPathDenied({
            machine: m,
            level: c.var.level,
            action: HubFileAction.Upload,
            paths: [target.path, ...(q.get('dir') ? [q.get('dir')!] : [])],
            settingsPath: ctx.settings.path,
          })
        ) {
          ctx.audit.log(c.var.who, 'denied.hub_file', { machine: m.id, path: target.path });
          throw forbidden();
        }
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
      one.get('/uploads/:uploadId', ctx.writable, async (c) => {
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
      one.delete('/uploads/:uploadId', ctx.writable, async (c) => {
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
        ctx.writable,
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
          if (
            isLocalHubPathDenied({
              machine: m,
              level: c.var.level,
              action: HubFileAction.Upload,
              paths: [target.path, ...(dir ? [dir] : [])],
              settingsPath: ctx.settings.path,
            })
          ) {
            ctx.audit.log(c.var.who, 'denied.hub_file', { machine: m.id, path: target.path });
            throw forbidden();
          }
          const opened = await openSourceFile(ctx, c, from, fromPath, maxUpload, offset);
          const effectiveFp = uploadId ? copySourceFingerprint(opened.src.id, fromPath, opened.stat, sourceFingerprint) : sourceFingerprint;
          ctx.audit.log(c.var.who, 'file.copy_from', {
            from: opened.src.id,
            fromPath,
            machine: m.id,
            path: target.path,
            size: opened.stat.size,
            ...(uploadId ? { uploadId, offset } : {}),
          });
          let dstConn: AgentStream;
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
              copyOptions(c, offset),
            );
            dstConn = verifiedDestination(conn, offset, init.upload?.offset, opened.prefix, init.prefix_sha256);
          } catch (e) {
            opened.conn.reader.release();
            opened.conn.stream.destroy();
            if (e instanceof Fail) throw e;
            if (e instanceof AgentError && e.reply) throw uploadFailure(e.reply, false);
            throw new Fail('transport', 502, (e as Error).message);
          }
          return copyStreamResponse(
            opened.conn,
            dstConn,
            Math.max(0, opened.stat.size - offset),
            opened.stat.size,
            offset,
            maxUpload,
            c.req.raw.signal,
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
          t.fail?.(e instanceof TransferFail ? e.code : failCode(e));
          t.ended?.('broken');
          throw e;
        }
      });
    },
  });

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
  ctx: FeatureContext,
  c: Ctx,
  from: string,
  fromPath: string,
  maxSize: number,
  offset = 0,
): Promise<{ src: Machine; conn: AgentStream; stat: Stat; prefix?: string }> {
  const src = ctx.machines.get(from);
  if (!src) throw new Fail('not_found', 404, 'unknown machine');
  const srcLevel = ctx.caller(c).machineLevel(src.id, 'files');
  if (!srcLevel || !atLeast(srcLevel, 'operate')) throw forbidden();
  if (
    isLocalHubPathDenied({
      machine: src,
      level: srcLevel,
      action: HubFileAction.Read,
      paths: [fromPath],
      settingsPath: ctx.settings.path,
    })
  ) {
    ctx.audit.log(c.var.who, 'denied.hub_file', { machine: src.id, path: fromPath });
    throw forbidden();
  }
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
      void pipeAgentChunks(srcConn, dstConn, remaining, limit, {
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
  if (
    isLocalHubPathDenied({
      machine: m,
      level: c.var.level,
      action: HubFileAction.Download,
      paths,
      settingsPath: ctx.settings.path,
    })
  ) {
    ctx.audit.log(c.var.who, 'denied.hub_file', { machine: m.id, paths });
    throw new TransferFail(403, 'not allowed', 'forbidden');
  }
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

/** Bounds the paths an audit record lists; it counts them all. */
const MAX_AUDIT_PATHS = 50;

/** Adds the paths a change acts on to its audit record. */
export function auditTargets(
  fields: AuditFields,
  p: { path?: string; paths?: string[]; dests?: string[]; to?: string; dir?: string },
): void {
  if (p.path) fields.path = p.path;
  if (p.paths?.length) {
    fields.paths = p.paths.slice(0, MAX_AUDIT_PATHS);
    fields.count = p.paths.length;
  }
  if (p.dests?.length) fields.dests = p.dests.slice(0, MAX_AUDIT_PATHS);
  if (p.to) fields.to = p.to;
  if (p.dir) fields.dir = p.dir;
}

/** A whole number, signed when signed; undefined otherwise. */
const wholeNumber = (s: string | null, signed = false) =>
  s !== null && (signed ? /^-?\d+$/ : /^\d+$/).test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;

/** A save's query: path, and the state the editor loaded the file in
 * (mtime, in milliseconds since 1970, before it for an older file; size),
 * or new=1 for a file that must not exist, or force=1. */
export function writeParams(q: URLSearchParams): { path: string; expect?: Entry; force?: true } {
  const path = q.get('path') ?? '';
  if (!path) throw new Fail('bad_request', 400, 'path required');
  if (q.get('force') === '1') return { path, force: true };
  if (q.get('new') === '1') return { path };
  const mtime = wholeNumber(q.get('mtime'), true);
  const size = wholeNumber(q.get('size'));
  if (mtime === undefined || size === undefined) throw new Fail('bad_request', 400, 'mtime and size, new=1 or force=1 required');
  return { path, expect: { path, exists: true, size, mtime } };
}

/** An upload's query (and optional X-Upload-* headers): path, replace=1 to
 * write the file there instead of taking a free name, and optional resumable
 * lease metadata. */
export function uploadParams(q: URLSearchParams, headers?: Headers): { path: string; replace?: true } & ResumableMeta {
  const path = q.get('path') ?? '';
  if (!path) throw new Fail('bad_request', 400, 'path required');
  const meta = headers ? parseResumableMeta(q, headers) : parseResumableMeta(q, new Headers());
  return { path, ...(q.get('replace') === '1' ? { replace: true as const } : {}), ...meta };
}

/** The status of a failure the agent answered with code, as for every
 * action (offline 409, transport 502, not_found 404, others 400). */
/** A save refused because the file changed since the editor loaded it:
 * 409 with the file's state now (current), which the editor offers to
 * reload or overwrite. */
export class Conflict extends Fail {
  readonly current: Entry;

  constructor(current: Entry) {
    super('conflict', 409, 'file changed');
    this.current = current;
  }

  override body() {
    return { ...super.body(), current: this.current };
  }
}

/** The file's state in a conflict's message ("conflict: " and its JSON). */
export function conflictOf(message: string): Entry {
  let raw: unknown;
  try {
    raw = JSON.parse(message.replace(/^conflict: /, ''));
  } catch {
    // none
  }
  const r = entry.safeParse(raw);
  return r.success ? r.data : { path: '', exists: false, size: 0, mtime: 0 };
}

/** Runs an action that takes a body (write, upload): its reply, the body as
 * chunks, then the line with the result. */
async function send(
  m: Machine,
  action: 'write' | 'upload',
  params: Record<string, unknown> & { path: string },
  body: Uint8Array | Request,
  limit: number,
  signal: AbortSignal,
  opts: { earlyReply?: boolean; offset?: number } = {},
): Promise<Result> {
  const wireParams = opts.earlyReply ? { ...params, earlyReply: true } : params;
  let init: unknown;
  let conn: AgentStream;
  try {
    ({ result: init, conn } = await open(m, filesProtocol, action, wireParams as never, { signal }));
  } catch (e) {
    if (action === 'upload') remapUploadFail(e);
    throw e;
  }
  if ((opts.offset ?? 0) > 0 && !(init as { upload?: unknown }).upload) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('outdated', 409, "the machine's node does not support resumable uploads");
  }
  let rep: Reply;
  try {
    rep = await sendChunks(conn, body, limit, { earlyReply: opts.earlyReply });
  } catch (e) {
    if (e instanceof Fail) throw e;
    throw new Fail('transport', 502, (e as Error).message);
  }
  if (!rep.ok) throw uploadFailure(rep, true);
  const r = result.safeParse(rep.plugin ?? {});
  if (!r.success) throw new Fail('invalid_result', 502, `files.${action}: ${r.error.message}`);
  return r.data;
}

export interface FilesOptions {
  /** The platform of the hub's host, whose file manager Reveal opens. */
  platform?: string;
  /** Maximum save body size in bytes (default MAX_WRITE; injectable for tests). */
  maxWrite?: number;
  /** Maximum upload body size in bytes (default MAX_UPLOAD; injectable for tests). */
  maxUpload?: number;
  /** Notified after a file or directory mutation succeeds on a machine. */
  onMutate?: (machineId: string, paths: readonly string[]) => void;
}

export interface FilesFeature extends ReturnType<typeof defineFeature> {
  /** Re-stats unwatched subscribed paths on machineId after external Hub writes. */
  nudge(machineId: string, paths: readonly string[]): void;
}

export const filesFeature = (o: FilesOptions = {}): FilesFeature => {
  let nudgeFn: ((machineId: string, paths: readonly string[]) => void) | undefined;
  const def = defineFeature({
    id: 'files',
    operation: 'files',
    settings,
    wsEvents: WS_EVENTS,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const api = ctx.machineApi;
      const platform = o.platform ?? process.platform;
      const maxWrite = o.maxWrite ?? MAX_WRITE;
      const maxUpload = o.maxUpload ?? MAX_UPLOAD;

      // The paths pages follow (watch.ts): what the machines' nodes tell of
      // them goes to the pages that follow each, checked as a stat of them
      // would be (the page's level on the machine for the explorer, the
      // hub's own files) when they ask and whenever something is sent.
      const watches = new FileWatches({
        ready: (id) => ctx.machines.get(id)?.ready ?? false,
        open: async (id, signal) => {
          const m = ctx.machines.get(id);
          if (!m) throw new Error('unknown machine');
          try {
            return (await open(m, filesProtocol, 'watch', {}, { signal })).conn;
          } catch (e) {
            // A node of an earlier release does not know the action.
            if (e instanceof Fail && e.code === 'bad_params' && e.message.includes('unknown action')) throw new WatchUnsupported(e.message);
            throw e;
          }
        },
      });
      const watchers = new WeakMap<Page, Watcher>();
      const watcherOf = (p: Page): Watcher => {
        let w = watchers.get(p);
        if (!w)
          watchers.set(
            p,
            (w = {
              send: (m: string, data: WatchMessage) => p.send({ t: 'plugin', plugin: 'files', m, data }),
              may: (m: string, path?: string) => {
                const machine = ctx.machines.get(m);
                if (!machine || !p.caller || !ctx.enabledFor(p.client)) return false;
                const level = p.caller.machineLevel(m, 'files', 'files');
                if (!level || !atLeast(level, 'view')) return false;
                return (
                  path === undefined ||
                  !isLocalHubPathDenied({ machine, level, action: HubFileAction.Read, paths: [path], settingsPath: ctx.settings.path })
                );
              },
            }),
          );
        return w;
      };
      ctx.pages.on('files.watch', (p, msg) => {
        if (typeof msg.m !== 'string' || !Array.isArray(msg.paths)) return;
        watches.set(watcherOf(p), msg.m, msg.paths);
      });
      ctx.pages.onOpen((p) => () => {
        const w = watchers.get(p);
        if (w) watches.drop(w);
      });
      ctx.machines.subscribe({ state: (st) => watches.machineChanged(st.id) });
      ctx.onForget((m) => watches.forget(m));
      ctx.service('watches', async (signal) => {
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
        watches.close();
      });

      const nudgeUnwatched = (machineId: string, paths: readonly string[]) => {
        const m = ctx.machines.get(machineId);
        if (!m || !paths.length) return;
        watches.nudgeUnwatched(machineId, paths, (ps) =>
          ctx.call(m, filesProtocol, 'stat', { paths: ps.slice(0, MAX_STAT) }, { signal: AbortSignal.timeout(STAT_MS) }),
        );
      };
      nudgeFn = nudgeUnwatched;
      const noteMutated = (machineId: string, paths: readonly string[]) => {
        if (!paths.length) return;
        nudgeUnwatched(machineId, paths);
        o.onMutate?.(machineId, paths);
      };

      // The state of paths (1 to MAX_STAT), which the explorer polls for the
      // directories it shows. A POST for the length of its paths (more than
      // proxies take in a URL) that changes nothing: a viewer polls.
      api.post('/stat', jsonBody(z.object({ paths: z.array(z.string()).optional() }), { limit: MAX_BODY }), async (c) => {
        const { paths = [] } = c.req.valid('json');
        if (paths.length === 0 || paths.length > MAX_STAT) throw new Fail('bad_request', 400, `between 1 and ${MAX_STAT} paths`);
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: HubFileAction.Read,
          paths,
          settingsPath: ctx.settings.path,
        });
        const entries = await ctx.call(c.var.machine, filesProtocol, 'stat', { paths }, { signal: c.req.raw.signal });
        noStore(c);
        return c.json({ entries });
      });

      // Bounded recursive file/dir search under ?dir= for @ path completion
      // (match=fuzzy, .gitignore-aware) and the file explorer's whole-project
      // filename filter (match=name, optional regex/hidden/exclude).
      api.get('/find', async (c) => {
        const q = queryOf(c);
        const dir = q.get('dir') ?? '';
        if (!dir || Buffer.byteLength(dir) > 4096 || dir.includes('\0')) throw new Fail('bad_request', 400, 'dir required');
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: HubFileAction.Read,
          paths: [dir],
          settingsPath: ctx.settings.path,
        });
        const query = q.get('query') ?? '';
        if (Buffer.byteLength(query) > 256 || /[\0\r\n]/.test(query)) throw new Fail('bad_request', 400, 'invalid query');
        const limitRaw = q.get('limit');
        let limit: number | undefined;
        if (limitRaw !== null && limitRaw !== '') {
          if (!/^\d+$/.test(limitRaw)) throw new Fail('bad_request', 400, 'limit must be an integer');
          const n = Number(limitRaw);
          if (n < 1 || n > MAX_FIND_LIMIT) throw new Fail('bad_request', 400, `limit must be between 1 and ${MAX_FIND_LIMIT}`);
          limit = n;
        }
        const matchRaw = q.get('match');
        let match: 'fuzzy' | 'name' | undefined;
        if (matchRaw !== null && matchRaw !== '') {
          if (matchRaw !== 'fuzzy' && matchRaw !== 'name') throw new Fail('bad_request', 400, 'match must be fuzzy or name');
          match = matchRaw;
        }
        const parseFlag = (key: string): boolean | undefined => {
          const v = q.get(key);
          if (v === null || v === '') return undefined;
          if (v === '1' || v === 'true') return true;
          if (v === '0' || v === 'false') return false;
          throw new Fail('bad_request', 400, `${key} must be 1 or 0`);
        };
        const regex = parseFlag('regex');
        const hidden = parseFlag('hidden');
        let exclude: string[] | undefined;
        if (q.has('exclude')) {
          const raw = q.getAll('exclude');
          exclude = raw.length === 1 && raw[0] === '' ? [] : raw;
          const problem = excludeProblem(exclude);
          if (problem) throw new Fail('bad_request', 400, problem);
        }
        const res = await ctx.call(
          c.var.machine,
          filesProtocol,
          'find',
          {
            dir,
            ...(query ? { query } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(match !== undefined ? { match } : {}),
            ...(regex !== undefined ? { regex } : {}),
            ...(hidden !== undefined ? { hidden } : {}),
            ...(exclude !== undefined ? { exclude } : {}),
          },
          { signal: c.req.raw.signal },
        );
        // A search of home (or /) reaches the hub's state directory below
        // it: its entries leave the answer as its own reads are refused.
        const denied = localHubReadDenier({ machine: c.var.machine, level: c.var.level, settingsPath: ctx.settings.path });
        noStore(c);
        return c.json(denied ? { ...res, matches: res.matches.filter((m) => !denied(m.path)) } : res);
      });

      // Properties: what paths hold (how many files and folders, their
      // bytes), walked on the machine when asked and bounded there (partial
      // beyond). It changes nothing, as the stat: a POST for the length of
      // its paths, which a viewer may send; the request's end stops the walk.
      api.post('/usage', jsonBody(z.object({ paths: z.array(z.string()).optional() }), { limit: MAX_BODY }), async (c) => {
        const { paths = [] } = c.req.valid('json');
        if (paths.length === 0 || paths.length > MAX_USAGE_PATHS || paths.some((p) => !p || p.includes('\0')))
          throw new Fail('bad_request', 400, `between 1 and ${MAX_USAGE_PATHS} paths`);
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: HubFileAction.Read,
          paths,
          settingsPath: ctx.settings.path,
        });
        let r;
        try {
          r = await ctx.call(c.var.machine, filesProtocol, 'usage', { paths }, { signal: c.req.raw.signal });
        } catch (e) {
          // A node of an earlier release, until one of this build takes over.
          if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message))
            throw new Fail('outdated', 400, "the machine's node does not measure folders");
          throw e;
        }
        noStore(c);
        return c.json(r);
      });

      // The changes: their JSON is the action's parameters.
      const change = <K extends Change>(action: K) =>
        api.post(`/${action}`, ctx.mutating(action), jsonBody(filesProtocol.actions[action].params, { limit: MAX_BODY }), async (c) => {
          // The parameters have no transforms: what is validated is what goes.
          const p = c.req.valid('json') as ParamsOf<(typeof filesProtocol.actions)[K]>;
          auditTargets(c.var.audit, p);
          const targets: string[] = [];
          if ('path' in p && typeof p.path === 'string') targets.push(p.path);
          if ('paths' in p && Array.isArray(p.paths)) targets.push(...p.paths);
          if ('to' in p && typeof p.to === 'string') targets.push(p.to);
          if ('dir' in p && typeof p.dir === 'string') targets.push(p.dir);
          if ('dests' in p && Array.isArray(p.dests)) targets.push(...p.dests);
          assertLocalHubPathAllowed({
            machine: c.var.machine,
            level: c.var.level,
            action: HubFileAction.Mutate,
            paths: targets,
            settingsPath: ctx.settings.path,
          });
          let r;
          try {
            r = await ctx.call(c.var.machine, filesProtocol, action, p, { signal: c.req.raw.signal });
          } catch (e) {
            // An action a node of an earlier release does not have (untrash),
            // until one of this build takes over.
            if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message))
              throw new Fail('outdated', 400, `the machine's node does not ${action}`);
            throw e;
          }
          noteMutated(c.var.machine.id, [...targets, ...(r.paths ?? [])]);
          noStore(c);
          return c.json(r);
        });
      for (const action of CHANGES) change(action);

      // Saves an editor's text (the body, at most MAX_WRITE bytes). Streams
      // directly to the node without buffering the full body in hub RAM; a
      // file that changed since the editor loaded it is a Conflict.
      api.post('/write', ctx.mutating('write'), async (c) => {
        const p = writeParams(queryOf(c));
        const size = contentLength(c.req.raw);
        auditTargets(c.var.audit, p);
        if (p.force) c.var.audit.force = true;
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: HubFileAction.Write,
          paths: [p.path],
          settingsPath: ctx.settings.path,
        });
        if (size > maxWrite) throw new Fail('too_large', 413, `more than ${maxWrite} bytes`);
        let r: Result;
        try {
          r = await send(
            c.var.machine,
            'write',
            p,
            c.req.raw,
            maxWrite,
            AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(WRITE_MS)]),
          );
        } catch (e) {
          if (e instanceof Fail && e.code === 'conflict') throw new Conflict(conflictOf(e.message));
          throw e;
        }
        noteMutated(c.var.machine.id, [p.path, ...(r.paths ?? [])]);
        noStore(c);
        return c.json(r);
      });

      // Copies a file directly from another machine into a folder on this
      // machine (as /p/files/upload, supporting replace=true and resumable
      // uploadId/offset): reads Op.FsRead on the source machine and pipes
      // straight into files.upload on this machine, streaming NDJSON progress.
      api.post(
        '/copy-from',
        ctx.mutating('copy_from'),
        jsonBody(
          z.object({
            from: z.string().min(1),
            fromPath: z.string().min(1),
            path: z.string().min(1),
            replace: z.boolean().optional(),
            uploadId: z.string().regex(UPLOAD_ID_RE).optional(),
            offset: z.number().int().min(0).optional(),
            sourceFingerprint: z.string().max(256).optional(),
          }),
          { limit: MAX_BODY },
        ),
        async (c) => {
          const { from, fromPath, path, replace, uploadId, offset = 0, sourceFingerprint } = c.req.valid('json');
          c.var.audit.from = from;
          c.var.audit.fromPath = fromPath;
          c.var.audit.path = path;
          if (replace) c.var.audit.replace = true;
          if (uploadId) c.var.audit.uploadId = uploadId;
          assertLocalHubPathAllowed({
            machine: c.var.machine,
            level: c.var.level,
            action: HubFileAction.Upload,
            paths: [path],
            settingsPath: ctx.settings.path,
          });
          const opened = await openSourceFile(ctx, c, from, fromPath, maxUpload, offset);
          const effectiveFp = uploadId ? copySourceFingerprint(opened.src.id, fromPath, opened.stat, sourceFingerprint) : sourceFingerprint;
          c.var.audit.size = opened.stat.size;
          const params = {
            path,
            ...(replace ? { replace: true } : {}),
            earlyReply: true,
            ...(uploadId ? { uploadId, offset, totalBytes: opened.stat.size } : {}),
            ...(effectiveFp ? { sourceFingerprint: effectiveFp } : {}),
            ...(offset > 0 ? { verifyPrefix: true } : {}),
          };
          let dstConn: AgentStream;
          try {
            const { result: init, conn } = await open(c.var.machine, filesProtocol, 'upload', params, copyOptions(c, offset));
            dstConn = verifiedDestination(conn, offset, init.upload?.offset, opened.prefix, init.upload?.prefixSha256);
          } catch (e) {
            opened.conn.reader.release();
            opened.conn.stream.destroy();
            remapUploadFail(e);
          }
          return copyStreamResponse(
            opened.conn,
            dstConn,
            Math.max(0, opened.stat.size - offset),
            opened.stat.size,
            offset,
            maxUpload,
            c.req.raw.signal,
            (rep) => {
              if (!rep.ok) throw uploadFailure(rep, true);
              const parsed = result.safeParse(rep.plugin ?? {});
              if (!parsed.success) throw new Fail('invalid_result', 502, `files.copy_from: ${parsed.error.message}`);
              noteMutated(c.var.machine.id, [path, ...(parsed.data.paths ?? [])]);
              return { t: 'done', result: parsed.data };
            },
          );
        },
      );

      // Uploads a file from the browser (the body, at most MAX_UPLOAD bytes)
      // into a folder: under a free name, or over the file there with
      // replace=1. Supports leased resumable uploads (uploadId/offset) and
      // duplex earlyReply on ENOSPC.
      api.post('/upload', ctx.mutating('upload'), async (c) => {
        const p = uploadParams(queryOf(c), c.req.raw.headers);
        const size = contentLength(c.req.raw);
        const offset = p.offset ?? 0;
        auditTargets(c.var.audit, p);
        c.var.audit.size = size;
        if (p.replace || p.mode === 'overwrite') c.var.audit.replace = true;
        if (p.uploadId) c.var.audit.uploadId = p.uploadId;
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: HubFileAction.Upload,
          paths: [p.path],
          settingsPath: ctx.settings.path,
        });
        if (size > maxUpload || (size >= 0 && offset + size > maxUpload) || (p.totalBytes !== undefined && p.totalBytes > maxUpload)) {
          throw new Fail('too_large', 413, `more than ${maxUpload} bytes`);
        }
        const remainingLimit = Math.max(0, maxUpload - offset);
        const r = await send(c.var.machine, 'upload', p, c.req.raw, remainingLimit, c.req.raw.signal, {
          earlyReply: true,
          offset,
        });
        noteMutated(c.var.machine.id, [p.path, ...(r.paths ?? [])]);
        noStore(c);
        return c.json(r);
      });

      // Queries persisted byte offset and lease expiry of a resumable explorer upload.
      api.get('/uploads/:uploadId', ctx.writable, async (c) => {
        const uploadId = c.req.param('uploadId') ?? '';
        if (!UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_request', 400, 'invalid uploadId');
        let res;
        try {
          res = await ctx.call(c.var.machine, filesProtocol, 'uploadQuery', { uploadId }, { signal: c.req.raw.signal });
        } catch (e) {
          if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message)) {
            throw new Fail('not_found', 404, 'upload not found');
          }
          throw e;
        }
        if (!res.lease) throw new Fail('not_found', 404, 'upload not found');
        noStore(c);
        return c.json(res.lease);
      });

      // Explicitly aborts and deletes a resumable explorer upload's staged temp file.
      api.delete('/uploads/:uploadId', ctx.mutating('upload_abort'), async (c) => {
        const uploadId = c.req.param('uploadId') ?? '';
        if (!UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_request', 400, 'invalid uploadId');
        c.var.audit.uploadId = uploadId;
        try {
          const res = await ctx.call(c.var.machine, filesProtocol, 'uploadAbort', { uploadId }, { signal: c.req.raw.signal });
          noStore(c);
          return c.json(res);
        } catch (e) {
          if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message)) {
            noStore(c);
            return c.json({ removed: false });
          }
          throw e;
        }
      });

      // Reveal in Finder: only for the hub's own machine (its agent runs on
      // the hub's host) and a client on that host, whose screen the window
      // opens on.
      const unrevealable = (c: Ctx): string =>
        !c.var.machine.local
          ? 'remote_machine'
          : !c.var.sameHost
            ? 'local_only'
            : platform !== 'darwin' && platform !== 'linux'
              ? 'reveal_unavailable'
              : '';
      api.get('/reveal', (c) => {
        noStore(c);
        return c.json({ available: unrevealable(c) === '' });
      });
      // It runs a program on the hub's host: refused below operate and
      // audited, as the changes are.
      api.post(
        '/reveal',
        ctx.mutating('reveal'),
        jsonBody(z.object({ path: z.string().optional().default('') }), { limit: MAX_BODY }),
        async (c) => {
          const { path } = c.req.valid('json');
          c.var.audit.path = path;
          if (path) {
            assertLocalHubPathAllowed({
              machine: c.var.machine,
              level: c.var.level,
              action: HubFileAction.Read,
              paths: [path],
              settingsPath: ctx.settings.path,
            });
          }
          const why = unrevealable(c);
          if (why) throw new Fail(why, why === 'local_only' ? 403 : 400, "only the hub's own machine, from its host's screen");
          const r = await ctx.call(c.var.machine, filesProtocol, 'reveal', { path }, { signal: c.req.raw.signal });
          noStore(c);
          return c.json(r);
        },
      );
    },
  });
  return {
    ...def,
    nudge: (machineId, paths) => nudgeFn?.(machineId, paths),
  };
};
