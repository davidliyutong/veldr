// Machine-side handler for agentproto Op.Logs: reads the redacted tail of an
// allowlisted node/feature log file (never accepts arbitrary filesystem paths,
// never follows symlinks, capped at 64 KiB per AGENTS.md Rule 6).
import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import { writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Conn } from './stream.ts';

/** Hard per-read upper bound for Op.Logs (AGENTS.md Rule 6). */
export const MAX_LOG_READ_BYTES = 64 * 1024;
const MIN_LOG_READ_BYTES = 1024;

/** Maps safe log basenames to their absolute paths; ignores duplicates and unsafe names. */
function buildAllowlist(logPaths: readonly string[]): Map<string, string> {
  const byName = new Map<string, string>();
  for (const p of logPaths) {
    if (!p || p.includes('\0')) continue;
    const name = posix.basename(p);
    if (!name || name === '.' || name === '..' || name.includes('/')) continue;
    if (!byName.has(name)) byName.set(name, p);
  }
  return byName;
}

/** Reads the trailing `maxBytes` of `filePath` without following symlinks. */
async function readRedactedTail(filePath: string, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(filePath, flags);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { text: '', truncated: false };
    }
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw Object.assign(new Error('log target is not a regular file'), { code: 'EINVAL' });
    }
    if (st.size === 0) return { text: '', truncated: false };
    const truncated = st.size > maxBytes;
    const toRead = truncated ? maxBytes : st.size;
    const offset = truncated ? st.size - maxBytes : 0;
    const buf = Buffer.allocUnsafe(toRead);
    let total = 0;
    while (total < toRead) {
      const { bytesRead } = await fh.read(buf, total, toRead - total, offset + total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    let slice = buf.subarray(0, total);
    if (truncated && slice.length > 0) {
      // Skip any partial leading UTF-8 continuation bytes so we never emit U+FFFD.
      let start = 0;
      while (start < slice.length && (slice[start]! & 0xc0) === 0x80) start++;
      if (start > 0) slice = slice.subarray(start);
    }
    const raw = slice.toString('utf8');
    const text = defaultRedactor.redactText(raw, { maxBytes: MAX_LOG_READ_BYTES });
    return { text, truncated };
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function serveLogs(conn: Conn, h: Header, logPaths: readonly string[]): Promise<void> {
  const allowlist = buildAllowlist(logPaths);
  const sources = [...allowlist.keys()].sort();
  const requested = typeof h.log === 'string' && h.log.trim() ? h.log.trim() : undefined;

  if (requested !== undefined) {
    if (requested.includes('/') || requested.includes('\\') || requested.includes('..') || !allowlist.has(requested)) {
      await writeLine(conn.stream, {
        ok: false,
        code: 'not_found',
        error: `unknown log source ${JSON.stringify(requested)}`,
      } satisfies Reply);
      return;
    }
  }

  const name = requested ?? (allowlist.has('node.log') ? 'node.log' : (sources[0] ?? ''));
  const target = name ? allowlist.get(name) : undefined;
  const rawCap = typeof h.max_bytes === 'number' && Number.isFinite(h.max_bytes) ? Math.trunc(h.max_bytes) : MAX_LOG_READ_BYTES;
  const maxBytes = Math.max(MIN_LOG_READ_BYTES, Math.min(rawCap, MAX_LOG_READ_BYTES));

  if (!target) {
    await writeLine(conn.stream, {
      ok: true,
      logs: { sources, name: '', text: '', truncated: false },
    } satisfies Reply);
    return;
  }

  try {
    const { text, truncated } = await readRedactedTail(target, maxBytes);
    await writeLine(conn.stream, {
      ok: true,
      logs: { sources, name, text, truncated },
    } satisfies Reply);
  } catch (e) {
    const sys = classifySystemError(e);
    const detail = defaultRedactor.redactLine(e instanceof Error ? e.message : String(e));
    await writeLine(conn.stream, {
      ok: false,
      code: sys?.code ?? 'io_error',
      error: detail || 'failed to read log',
      ...(detail ? { detail } : {}),
    } satisfies Reply);
  }
}
