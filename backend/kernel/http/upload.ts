// Shared upload request and failure mapping for raw and plugin file writes.
import { Op, type Header, type Reply } from '../../shared/proto/agentproto/index.ts';
import { sendChunks } from './body.ts';
import type { Machine } from '../machines/machine.ts';
import { agentFail } from '../agent.ts';
import { Fail } from '../fail.ts';
import { AgentError } from '../machines/transport/session.ts';

/** Valid resumable upload token (URL-safe, no path separators). */
export const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type ResumableMeta = {
  uploadId?: string;
  offset?: number;
  totalBytes?: number;
  sourceFingerprint?: string;
  mtimeMs?: number;
  mode?: 'overwrite' | 'rename' | 'skip' | 'fail';
};

/** Parses optional resumable upload parameters from query params or X-Upload-* headers
 * (query params take precedence). */
export function parseResumableMeta(q: URLSearchParams, headers: Headers): ResumableMeta {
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

/** Maps a failed upload reply to its HTTP status and error code (507 for no_space,
 * 413 for too_large, 409 for offset_mismatch/upload_mismatch/busy/incomplete). */
export function uploadFailure(rep: Reply, useAgentFail: boolean): Fail {
  const code = rep.code || 'failed';
  const msg = rep.error ?? '';
  switch (code) {
    case 'too_large':
      return new Fail('too_large', 413, msg || 'file too large');
    case 'no_space':
      return new Fail('no_space', 507, msg || 'no space left on device', { detail: rep.detail });
    case 'offset_mismatch':
    case 'upload_mismatch':
    case 'upload_committed':
    case 'busy':
    case 'incomplete':
      return new Fail(code, 409, msg || code, { detail: rep.detail });
    default:
      return useAgentFail ? agentFail(code, msg, rep.detail) : new Fail(code, 502, msg, { detail: rep.detail });
  }
}

type Destination = Pick<Header, 'unique' | 'mkdirs' | 'guarded'> & { path: string };

function transportFailure(e: unknown, guarded: boolean): never {
  if (e instanceof Fail) throw e;
  if (e instanceof AgentError && e.reply) throw uploadFailure(e.reply, guarded);
  throw new Fail('transport', 502, (e as Error).message);
}

export async function openUpload(
  machine: Machine,
  target: Destination,
  meta: ResumableMeta,
  options: { signal: AbortSignal; timeoutMs?: number },
  verifyPrefix = false,
) {
  try {
    const { conn, reply } = await machine.open(
      {
        op: Op.FsWrite,
        ...target,
        early_reply: true,
        upload_id: meta.uploadId,
        offset: meta.offset,
        total_bytes: meta.totalBytes,
        source_fingerprint: meta.sourceFingerprint,
        upload_mode: meta.mode,
        mtime_ms: meta.mtimeMs,
        verify_prefix: verifyPrefix || undefined,
      },
      options,
    );
    if (meta.uploadId && (reply.upload?.upload_id !== meta.uploadId || reply.upload.offset !== (meta.offset ?? 0))) {
      conn.reader.release();
      conn.stream.destroy();
      throw new Fail('upload_mismatch', 409, 'unexpected upload lease');
    }
    return { conn, offset: reply.upload?.offset, prefix: reply.prefix_sha256 };
  } catch (e) {
    transportFailure(e, !!target.guarded);
  }
}

export async function uploadBody(machine: Machine, target: Destination, meta: ResumableMeta, req: Request, limit: number) {
  const offset = meta.offset ?? 0;
  const size = contentLength(req);
  if (offset > limit || (size >= 0 && size > limit - offset) || (meta.totalBytes !== undefined && meta.totalBytes > limit))
    throw new Fail('too_large', 413, 'file too large');
  const { conn } = await openUpload(machine, target, meta, { signal: req.signal });
  try {
    const rep = await sendChunks(conn, req, limit - offset, { earlyReply: true, leased: !!meta.uploadId, signal: req.signal });
    if (!rep.ok) throw uploadFailure(rep, !!target.guarded);
    return rep;
  } catch (e) {
    transportFailure(e, !!target.guarded);
  }
}

async function lease(machine: Machine, action: 'query' | 'abort', uploadId: string, signal: AbortSignal) {
  if (!UPLOAD_ID_RE.test(uploadId)) throw new Fail('bad_request', 400, 'invalid uploadId');
  try {
    return await machine.request({ op: Op.FsWrite, action, upload_id: uploadId }, { signal, timeoutMs: 20_000 });
  } catch (e) {
    if (e instanceof AgentError && e.reply?.code === 'not_found') throw new Fail('not_found', 404, 'upload not found');
    transportFailure(e, false);
  }
}

export async function queryUpload(machine: Machine, uploadId: string, signal: AbortSignal) {
  const { upload } = await lease(machine, 'query', uploadId, signal);
  if (!upload) throw new Fail('not_found', 404, 'upload not found');
  return {
    uploadId: upload.upload_id,
    offset: upload.offset,
    totalBytes: upload.total_bytes,
    leaseExpiresAt: upload.lease_expires_at,
    commit: upload.commit,
  };
}

export async function abortUpload(machine: Machine, uploadId: string, signal: AbortSignal) {
  const { removed } = await lease(machine, 'abort', uploadId, signal);
  return { removed: !!removed };
}

/** A request's declared length, -1 when not known. */
export function contentLength(req: Request): number {
  const h = req.headers.get('Content-Length');
  if (h !== null && /^\d+$/.test(h)) return Number(h);
  return req.body ? -1 : 0;
}

/** A whole number, signed when signed; undefined otherwise. */
export const wholeNumber = (s: string | null, signed = false) =>
  s !== null && (signed ? /^-?\d+$/ : /^\d+$/).test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;
