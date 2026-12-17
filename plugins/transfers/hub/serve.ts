// Serving a file of a machine over HTTP (GET /api/m/:id/file, a download
// of one file): ranges, so a video seeks without downloading everything;
// validators, so the editor and the browser's cache know a file that did
// not change; a content type that never makes a file an active document
// of the UI's origin (kernel/http/content.ts).
import { posix } from 'node:path';
import { Op, type Stat } from '../../../backend/shared/proto/agentproto/index.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import { agentBody, type Transfer } from '../../../backend/kernel/http/body.ts';
import { breakableResponse } from '../../../backend/kernel/http/breakable.ts';
import { FILE_CSP, contentType } from '../../../backend/kernel/http/content.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';
import { AgentError, closeStream, type AgentStream } from '../../../backend/kernel/machines/transport/session.ts';

/** A position in a Range header: digits. */
const INT = /^\d+$/;
/** Expanded yamux receive window for bulk file downloads (4 MiB). */
const BULK_STREAM_WINDOW = 4 << 20;

/** The one range of a Range header within a file of size bytes: its start
 * and length, the end clamped to the file; null for anything else (several
 * ranges, another unit, a start past the end). */
export function parseRange(h: string, size: number): { start: number; length: number } | null {
  if (!h.startsWith('bytes=') || h.includes(',')) return null;
  const spec = h.slice(6);
  const dash = spec.indexOf('-');
  if (dash < 0) return null;
  const a = spec.slice(0, dash);
  const b = spec.slice(dash + 1);
  if (a === '') {
    if (!INT.test(b)) return null;
    const n = Math.min(Number(b), size);
    return Number(b) > 0 ? { start: size - n, length: n } : null;
  }
  if (!INT.test(a)) return null;
  const start = Number(a);
  if (start < 0 || start >= size) return null;
  let end = size - 1;
  if (b !== '') {
    if (!INT.test(b) || Number(b) < start) return null;
    end = Math.min(end, Number(b));
  }
  return { start, length: end - start + 1 };
}

/** RFC 2045's tspecials. */
const TSPECIALS = '()<>@,;:\\"/[]?=';
const isToken = (s: string) => s !== '' && [...s].every((c) => c > ' ' && c < '\x7f' && !TSPECIALS.includes(c));

/** A Content-Disposition that saves the answer as name: a token as it is,
 * other ASCII quoted, anything else in RFC 2231's encoding. */
export function attachment(name: string): string {
  if ([...name].some((c) => (c < ' ' || c > '~') && c !== '\t')) {
    let enc = '';
    for (const b of Buffer.from(name, 'utf8')) {
      const c = String.fromCharCode(b);
      enc +=
        b <= 0x20 || b >= 0x7f || c === '*' || c === "'" || c === '%' || TSPECIALS.includes(c)
          ? `%${b.toString(16).toUpperCase().padStart(2, '0')}`
          : c;
    }
    return `attachment; filename*=utf-8''${enc}`;
  }
  if (isToken(name)) return `attachment; filename=${name}`;
  return `attachment; filename="${name.replace(/["\\]/g, '\\$&')}"`;
}

/** A failure of a transfer, with the code the downloads panel shows for
 * it. Its answer is plain text (plainErrors): the editor shows it. */
export class TransferFail extends Fail {
  constructor(status: number, message: string, code: string) {
    super(code, status, message);
  }
}

/** The download code of a refusal of the agent: the machine is not
 * connected, or the path is not there. */
export const failCode = (e: unknown): string => (e instanceof Fail && e.code === 'offline' ? 'unavailable' : 'not_found');

/** Keep three hex fields when the node supplies file identity (stamp or inode).
 * Older nodes without either identity field get a weak validator so RFC 9110
 * §13.1.5 If-Range fails closed to a full 200 download instead of splicing. */
export function fileEtag(st: Stat): string {
  if (st.stamp && /^[a-f0-9]{32}$/.test(st.stamp)) {
    return `"${st.stamp}-${st.size.toString(16)}-${st.mtime.toString(16)}"`;
  }
  if (typeof st.ino === 'number' && Number.isFinite(st.ino) && st.ino > 0) {
    return `"${Math.trunc(st.ino).toString(16)}-${st.size.toString(16)}-${st.mtime.toString(16)}"`;
  }
  return `W/"${st.size.toString(16)}-${st.mtime.toString(16)}"`;
}

/** RFC 9110 §13.1.2 If-None-Match matching (weak comparison). */
export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const target = etag.replace(/^W\//, '');
  for (const raw of trimmed.split(',')) {
    const tag = raw.trim().replace(/^W\//, '');
    if (tag === target) return true;
  }
  return false;
}

/** RFC 9110 §13.1.5 If-Range evaluation: strong ETag comparison (weak tags
 * W/"..." MUST NOT match) or HTTP-date match at whole-second precision when
 * the current resource has a strong validator (so legacy nodes without file
 * identity fail closed to 200 rather than splicing same-second replacements)
 * and Last-Modified is at least 60 s old per RFC 9110 §8.8.2.2.
 * Returns true when no If-Range header is present or when the condition holds. */
export function matchesIfRange(header: string | null, etag: string, mtimeMs: number, nowMs = Date.now()): boolean {
  if (!header) return true;
  const trimmed = header.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('W/') || trimmed.startsWith('w/')) return false;
  if (trimmed.startsWith('"')) return trimmed === etag;
  if (!etag.startsWith('"')) return false;
  if (nowMs - mtimeMs < 60_000) return false;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === Math.floor(mtimeMs / 1000);
}

/** Builds standard security, caching and content-type headers for a served file. */
function fileHeaders(st: Stat, download: boolean): { headers: Headers; etag: string } {
  const path = st.path ?? '';
  const etag = fileEtag(st);
  const h = new Headers({
    ETag: etag,
    'Last-Modified': new Date(st.mtime).toUTCString(),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  const ctype = contentType(path);
  h.set('Content-Type', ctype);
  // The browser's PDF viewer refuses sandboxed documents.
  if (ctype !== 'application/pdf') h.set('Content-Security-Policy', FILE_CSP);
  if (download) h.set('Content-Disposition', attachment(posix.basename(path)));
  return { headers: h, etag };
}

/** Answers req with the file of machine m that st describes (its path and
 * size), or the range asked for, as an attachment when download. The body
 * comes from the agent (fs.read) as the client takes it; t follows how it
 * goes. When maxSize is set, enforces it against the opened file's stat so a
 * file that grew past the limit after the pre-open stat is rejected with 413.
 * Throws a TransferFail when the file cannot be read. */
export async function serveFile(m: Machine, req: Request, st: Stat, download: boolean, t: Transfer, maxSize?: number): Promise<Response> {
  const path = st.path ?? '';
  const signal = t.cancelled ? AbortSignal.any([t.request, t.cancelled]) : t.request;
  const { headers: preHeaders, etag } = fileHeaders(st, download);
  const answer = (headers: Headers, status: number, how: 'complete' | 'broken' = 'complete', body: string | null = null) => {
    t.ended?.(how);
    return new Response(body, { status, headers });
  };
  const unsatisfiableRange = (headers: Headers, size: number) => {
    headers.delete('Content-Disposition');
    headers.set('Content-Range', `bytes */${size}`);
    headers.set('Content-Type', 'text/plain; charset=utf-8');
    t.fail?.('changed');
    return answer(headers, 416, 'broken', 'invalid range\n');
  };
  if (matchesIfNoneMatch(req.headers.get('If-None-Match'), etag)) return answer(preHeaders, 304);

  let start = 0;
  let length = st.size;
  let partial = false;
  let validateIfRange = false;
  const range = req.headers.get('Range');
  const ifRange = req.headers.get('If-Range');
  if (range && matchesIfRange(ifRange, etag, st.mtime)) {
    const r = parseRange(range, st.size);
    if (r) {
      ({ start, length } = r);
      partial = true;
      validateIfRange = Boolean(ifRange?.trim());
    } else if (st.size > 0) {
      // A resumed download of a file that shrank since.
      return unsatisfiableRange(preHeaders, st.size);
    }
  }
  if (req.method === 'HEAD' || length === 0) {
    preHeaders.set('Content-Length', String(length));
    if (partial) preHeaders.set('Content-Range', `bytes ${start}-${start + length - 1}/${st.size}`);
    t.range?.(start, length, st.size);
    return answer(preHeaders, partial ? 206 : 200);
  }

  const openRead = async (offset: number, readLength: number): Promise<{ stat: Stat; conn: AgentStream }> => {
    // Opened before the status goes out: a file removed since its stat is
    // still answered as not found.
    let reply;
    let conn;
    try {
      ({ reply, conn } = await m.open(
        { op: Op.FsRead, path, offset, length: readLength, ...(maxSize !== undefined ? { max_size: maxSize } : {}) },
        { signal },
      ));
    } catch (e) {
      if (e instanceof AgentError && e.reply?.code === 'too_large') {
        t.fail?.('too_large');
        throw new TransferFail(413, 'file too large', 'too_large');
      }
      const code = failCode(e);
      t.fail?.(code);
      throw new TransferFail(code === 'unavailable' ? 502 : 404, (e as Error).message, code);
    }
    const opened = reply.stat;
    if (!opened) {
      conn.reader.release();
      conn.stream.destroy();
      t.fail?.('unavailable');
      throw new TransferFail(502, 'missing stat', 'unavailable');
    }
    if (opened.is_dir) {
      conn.reader.release();
      conn.stream.destroy();
      t.fail?.('is_dir');
      throw new TransferFail(400, 'is a directory', 'is_dir');
    }
    if (maxSize !== undefined && opened.size > maxSize) {
      conn.reader.release();
      conn.stream.destroy();
      t.fail?.('too_large');
      throw new TransferFail(413, 'file too large', 'too_large');
    }
    return { stat: { ...opened, path: opened.path || path }, conn };
  };

  const serveFull = (opened: { stat: Stat; conn: AgentStream }) => {
    const { headers: h } = fileHeaders(opened.stat, download);
    const size = opened.stat.size;
    h.set('Content-Length', String(size));
    t.range?.(0, size, size);
    if (size === 0) {
      opened.conn.reader.release();
      closeStream(opened.conn.stream);
      return answer(h, 200);
    }
    opened.conn.stream.growWindow?.(BULK_STREAM_WINDOW);
    return breakableResponse(agentBody(opened.conn, { length: size }, t), { status: 200, headers: h });
  };

  if (!partial) return serveFull(await openRead(0, 0));

  const opened = await openRead(start, length);
  // Only an If-Range-validated 206 requires the opened descriptor to match the
  // pre-open validator; fall back once to a full 200 without re-checking.
  if (validateIfRange && (fileEtag(opened.stat) !== etag || opened.stat.size !== st.size)) {
    opened.conn.reader.release();
    opened.conn.stream.destroy();
    return serveFull(await openRead(0, 0));
  }
  const { headers: h } = fileHeaders(opened.stat, download);
  if (start >= opened.stat.size) {
    opened.conn.reader.release();
    opened.conn.stream.destroy();
    return unsatisfiableRange(h, opened.stat.size);
  }
  const servedLength = Math.min(length, opened.stat.size - start);
  h.set('Content-Length', String(servedLength));
  h.set('Content-Range', `bytes ${start}-${start + servedLength - 1}/${opened.stat.size}`);
  t.range?.(start, servedLength, opened.stat.size);
  opened.conn.stream.growWindow?.(BULK_STREAM_WINDOW);
  return breakableResponse(agentBody(opened.conn, { length: servedLength }, t), { status: 206, headers: h });
}

/** Serves a whole file in one agent round-trip (Op.FsRead returns stat on the
 * reply line before streaming bytes), avoiding the extra fs.stat RTT on plain
 * GET requests. When maxSize is set, files larger than maxSize are rejected
 * with 413 without streaming their contents (also safe against older agents
 * that ignore max_size). */
export async function serveFileDirect(
  m: Machine,
  path: string,
  download: boolean,
  maxSize: number | undefined,
  t: Transfer,
  statusOf: (e: unknown) => number,
): Promise<Response> {
  const signal = t.cancelled ? AbortSignal.any([t.request, t.cancelled]) : t.request;
  let reply;
  let conn;
  try {
    ({ reply, conn } = await m.open(
      {
        op: Op.FsRead,
        path,
        offset: 0,
        length: maxSize !== undefined ? maxSize + 1 : 0,
        ...(maxSize !== undefined ? { max_size: maxSize } : {}),
      },
      { signal },
    ));
  } catch (e) {
    if (e instanceof AgentError && e.reply) {
      if (e.reply.code === 'too_large') throw new Fail('too_large', 413, 'file too large');
      // A node of v0.6 says is_dir in its text only.
      if (e.reply.code === 'is_dir' || e.reply.error?.includes('is a directory')) throw new Fail('is_dir', 400, 'is a directory');
    }
    throw new Fail('stat', statusOf(e), (e as Error).message);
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
  if (maxSize !== undefined && st.size > maxSize) {
    conn.reader.release();
    conn.stream.destroy();
    throw new Fail('too_large', 413, 'file too large');
  }
  const { headers: h } = fileHeaders({ ...st, path: st.path || path }, download);
  t.range?.(0, st.size, st.size);
  h.set('Content-Length', String(st.size));
  if (st.size === 0) {
    conn.reader.release();
    closeStream(conn.stream);
    t.ended?.('complete');
    return new Response(null, { status: 200, headers: h });
  }
  conn.stream.growWindow?.(BULK_STREAM_WINDOW);
  return breakableResponse(agentBody(conn, { length: st.size }, t), { status: 200, headers: h });
}
