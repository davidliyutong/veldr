// Shared upload request and failure mapping for raw and plugin file writes.
import type { Reply } from '../../shared/proto/agentproto/index.ts';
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

const UPLOAD_STATUS_BY_CODE: Record<string, number> = {
  too_large: 413,
  no_space: 507,
  offset_mismatch: 409,
  upload_mismatch: 409,
  upload_committed: 409,
  busy: 409,
  incomplete: 409,
};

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

/** Remaps pre-reply errors from `open()` so upload-specific failures (e.g.
 * offset_mismatch, upload_mismatch, busy, no_space) carry HTTP 409/413/507
 * instead of agentFail's generic 400. */
export function remapUploadFail(e: unknown): never {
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
export function contentLength(req: Request): number {
  const h = req.headers.get('Content-Length');
  if (h !== null && /^\d+$/.test(h)) return Number(h);
  return req.body ? -1 : 0;
}

/** A whole number, signed when signed; undefined otherwise. */
export const wholeNumber = (s: string | null, signed = false) =>
  s !== null && (signed ? /^-?\d+$/ : /^\d+$/).test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;
