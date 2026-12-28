// An agent for the tests that serves the file ops from the real file
// system as the node does: fs.stat, fs.list, fs.read, fs.write (into a private file renamed once the end
// marker came) and fs.archive, whose "archive" is each file's name and
// bytes in a line (the hub passes the chunks on unread). The files
// plugin's actions go to a handler the test gives.
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { basename, dirname, join, posix, sep } from 'node:path';
import { fileStamp } from '../../../../../backend/machine/sys/file-stamp.ts';
import { SLUG } from '../../../../../backend/shared/lib/brand.ts';
import { write } from '../../../../../backend/shared/lib/streamio.ts';
import {
  ChunkReader,
  ChunkWriter,
  MAX_INLINE,
  Op,
  readBody,
  writeLine,
  type Header,
  type Reply,
  type Stat,
} from '../../../../../backend/shared/proto/agentproto/index.ts';
import { closeStream, type AgentStream } from '../../../../../backend/kernel/machines/transport/session.ts';

/** Serves a plugin action after its header (params decoded). */
export type PluginHandler = (action: string, params: Record<string, unknown>, conn: AgentStream) => Promise<void>;

/** A failed reply as the node writes one: its error's text, not_found,
 * denied or is_dir as the code of a missing, forbidden path or a
 * directory. */
function failure(e: unknown): Reply {
  const err = e as NodeJS.ErrnoException;
  const code =
    err.code === 'ENOENT' || err.code === 'ENOTDIR'
      ? 'not_found'
      : err.code === 'EACCES'
        ? 'denied'
        : err.code === 'EISDIR'
          ? 'is_dir'
          : undefined;
  return { ok: false, error: err.message, ...(code ? { code } : {}) };
}

export const statOf = (path: string, fi: Stats, link = false): Stat => ({
  name: posix.basename(path),
  path,
  size: fi.size,
  mode: fi.mode & 0o777,
  mtime: Math.floor(fi.mtimeMs),
  ...(!fi.isDirectory() ? { stamp: fileStamp(fi) } : {}),
  ...(Number.isSafeInteger(fi.ino) ? { ino: fi.ino } : {}),
  is_dir: fi.isDirectory(),
  ...(link ? { is_link: true } : {}),
});

/** The first free name of path: it, then name-1.ext, name-2.ext… */
async function freeName(path: string): Promise<string> {
  const dir = dirname(path);
  const base = basename(path);
  const dot = base.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ''];
  for (let i = 0; i < 1000; i++) {
    const p = i === 0 ? path : join(dir, `${stem}-${i}${ext}`);
    try {
      (await open(p, 'wx')).close();
      return p;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`no free name for ${base}`);
}

/** The files below root, depth first, with their names in the archive. */
async function* walk(root: string, name: string): AsyncGenerator<{ path: string; name: string }> {
  const fi = await stat(root);
  if (!fi.isDirectory()) {
    yield { path: root, name };
    return;
  }
  for (const e of (await readdir(root)).sort()) yield* walk(join(root, e), `${name}/${e}`);
}

export interface FsRootMap {
  /** Virtual POSIX prefix exposed to the hub (e.g. `/test-root`). */
  posix: string;
  /** Backing directory on the host's local file system. */
  local: string;
}

async function prefixDigest(f: Awaited<ReturnType<typeof open>>, size: number) {
  const hash = createHash('sha256');
  if (size > 0) for await (const chunk of f.createReadStream({ start: 0, end: size - 1, autoClose: false })) hash.update(chunk);
  return hash.digest('hex');
}

/** Serves the streams of the hub (the fake agent's serve). */
export function fsAgent(plugin?: PluginHandler, root?: FsRootMap) {
  const leases = new Map<string, { tmp: string; target: string; totalBytes: number; fingerprint?: string; leaseExpiresAt: number }>();
  const toLocal = (p: string): string => {
    if (!root) return p;
    if (p === root.posix) return root.local;
    if (p.startsWith(`${root.posix}/`)) return join(root.local, ...p.slice(root.posix.length + 1).split('/'));
    return p;
  };
  const toPosix = (lp: string): string => {
    if (!root) return lp;
    if (lp === root.local) return root.posix;
    if (lp.startsWith(root.local + sep)) return `${root.posix}/${lp.slice(root.local.length + 1).replaceAll('\\', '/')}`;
    return lp;
  };
  return async (h: Header, conn: AgentStream): Promise<void> => {
    const st = conn.stream;
    const reply = (r: Reply) => writeLine(st, r).catch(() => {});
    try {
      switch (h.op) {
        case Op.FsStat: {
          const p = h.path ?? '';
          const lp = toLocal(p);
          const l = await lstat(lp);
          const fi = l.isSymbolicLink() ? await stat(lp).catch(() => l) : l;
          await reply({ ok: true, stat: statOf(p, fi, l.isSymbolicLink()) });
          break;
        }
        case Op.FsList: {
          const p = h.path ?? '';
          const lp = toLocal(p);
          const entries: Stat[] = [];
          for (const name of await readdir(lp)) {
            const s = statOf(name, await stat(join(lp, name)));
            delete s.path;
            entries.push(s);
          }
          entries.sort((a, b) => (a.is_dir !== b.is_dir ? (a.is_dir ? -1 : 1) : a.name < b.name ? -1 : 1));
          const dir: Stat = { name: posix.basename(p), path: p, size: 0, mode: 0, mtime: 0, is_dir: true };
          const json = JSON.stringify(entries);
          if (json.length <= MAX_INLINE) await reply({ ok: true, stat: dir, entries });
          else {
            await reply({ ok: true, stat: dir, entries_length: Buffer.byteLength(json) });
            await write(st, json);
          }
          break;
        }
        case Op.FsRead: {
          const p = h.path ?? '';
          const lp = toLocal(p);
          const f = await open(lp);
          try {
            const fi = await f.stat();
            if (fi.isDirectory()) {
              await reply({ ok: false, code: 'is_dir', error: `${p} is a directory` });
              break;
            }
            if (h.max_size !== undefined && h.max_size >= 0 && fi.size > h.max_size) {
              await reply({ ok: false, code: 'too_large', error: 'file too large', stat: statOf(p, fi) });
              break;
            }
            const offset = h.offset ?? 0;
            let left = h.length && h.length > 0 && offset + h.length <= fi.size ? h.length : fi.size - offset;
            await reply({ ok: true, stat: statOf(p, fi), prefix_sha256: h.verify_prefix ? await prefixDigest(f, offset) : undefined });
            const buf = Buffer.alloc(256 << 10);
            for (let at = offset; left > 0;) {
              const { bytesRead } = await f.read(buf, 0, Math.min(buf.length, left), at);
              if (bytesRead === 0) break;
              await write(st, Buffer.from(buf.subarray(0, bytesRead)));
              at += bytesRead;
              left -= bytesRead;
            }
          } finally {
            await f.close();
          }
          break;
        }
        case Op.FsWrite: {
          if (h.guarded && plugin && !h.action) {
            await plugin(h.op, { ...h }, conn);
            break;
          }
          if (h.action === 'query') {
            const id = h.upload_id ?? '';
            const rec = leases.get(id);
            if (!rec) {
              await reply({ ok: false, code: 'not_found', error: 'upload not found' });
              break;
            }
            const fi = await stat(rec.tmp).catch(() => null);
            if (!fi) {
              leases.delete(id);
              await reply({ ok: false, code: 'not_found', error: 'upload not found' });
              break;
            }
            await reply({
              ok: true,
              upload: { upload_id: id, offset: fi.size, total_bytes: rec.totalBytes, lease_expires_at: rec.leaseExpiresAt },
            });
            break;
          }
          if (h.action === 'abort') {
            const id = h.upload_id ?? '';
            const rec = leases.get(id);
            if (rec) {
              await rm(rec.tmp, { force: true }).catch(() => {});
              leases.delete(id);
            }
            await reply({ ok: true, removed: !!rec });
            break;
          }
          const p = h.path ?? '';
          const lp = toLocal(p);
          if (h.mkdirs) await mkdir(dirname(lp), { recursive: true });
          const uploadId = h.upload_id;
          const existing = uploadId ? leases.get(uploadId) : undefined;
          let tmp: string;
          let f;
          let startOffset = 0;
          if (existing) {
            if (existing.target !== lp) {
              await reply({ ok: false, code: 'upload_mismatch', error: 'upload target path mismatch' });
              break;
            }
            if (existing.fingerprint && h.source_fingerprint && existing.fingerprint !== h.source_fingerprint) {
              await reply({ ok: false, code: 'upload_mismatch', error: 'upload source file changed' });
              break;
            }
            const fi = await stat(existing.tmp).catch(() => null);
            if (!fi) {
              leases.delete(uploadId!);
              await reply({ ok: false, code: 'offset_mismatch', error: 'staged file missing', detail: '0' });
              break;
            }
            const reqOff = h.offset ?? 0;
            if (reqOff !== fi.size) {
              await reply({ ok: false, code: 'offset_mismatch', error: `staged ${fi.size}, requested ${reqOff}`, detail: String(fi.size) });
              break;
            }
            tmp = existing.tmp;
            startOffset = fi.size;
            f = await open(tmp, 'r+');
          } else {
            if ((h.offset ?? 0) > 0) {
              await reply({ ok: false, code: 'offset_mismatch', error: 'no active lease', detail: '0' });
              break;
            }
            tmp = join(dirname(lp), `.${SLUG}-upload-${randomBytes(4).toString('hex')}`);
            f = await open(tmp, 'wx');
            if (uploadId) {
              leases.set(uploadId, {
                tmp,
                target: lp,
                totalBytes: h.total_bytes ?? 0,
                fingerprint: h.source_fingerprint,
                leaseExpiresAt: Date.now() + 24 * 60 * 60_000,
              });
            }
          }
          const leaseReply = uploadId
            ? {
                upload: {
                  upload_id: uploadId,
                  offset: startOffset,
                  total_bytes: h.total_bytes ?? 0,
                  lease_expires_at: leases.get(uploadId)?.leaseExpiresAt ?? Date.now() + 24 * 60 * 60_000,
                },
              }
            : {};
          await reply({ ok: true, ...leaseReply, prefix_sha256: h.verify_prefix ? await prefixDigest(f, startOffset) : undefined });
          let pos = startOffset;
          try {
            const cr = new ChunkReader(conn.reader);
            for (let b = await cr.read(); b !== null; b = await cr.read()) {
              await f.write(b, 0, b.length, pos);
              pos += b.length;
            }
          } catch (e) {
            await f.close();
            if (!uploadId) await rm(tmp, { force: true });
            await reply(failure(e));
            break;
          }
          await f.close();
          if (h.total_bytes !== undefined && pos !== h.total_bytes) {
            await reply({ ok: false, code: 'incomplete', error: `received ${pos} of ${h.total_bytes} bytes` });
            break;
          }
          if (uploadId) leases.delete(uploadId);
          const to = h.unique ? await freeName(lp) : lp;
          await rename(tmp, to);
          await reply({ ok: true, stat: statOf(toPosix(to), await stat(to)) });
          break;
        }
        case Op.FsArchive: {
          for (const p of h.paths ?? []) await stat(toLocal(p));
          await reply({ ok: true });
          const cw = new ChunkWriter(st);
          for (const r of h.paths ?? [])
            for await (const f of walk(toLocal(r), posix.basename(r))) {
              await cw.write(Buffer.from(`${f.name}\n`));
              const fh = await open(f.path);
              try {
                const buf = Buffer.alloc(256 << 10);
                for (;;) {
                  const { bytesRead } = await fh.read(buf, 0, buf.length, null);
                  if (bytesRead === 0) break;
                  await cw.write(Buffer.from(buf.subarray(0, bytesRead)));
                }
              } finally {
                await fh.close();
              }
            }
          await cw.finish();
          break;
        }
        case Op.Plugin: {
          if (h.plugin !== 'files' || !plugin) {
            await reply({ ok: false, error: 'unknown plugin', code: 'bad_params' });
            break;
          }
          const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
          await plugin(h.action ?? '', params, conn);
          break;
        }
        default:
          await reply({ ok: false, error: `unsupported op ${h.op}` });
      }
    } catch (e) {
      await reply(failure(e));
    }
    conn.reader.release();
    closeStream(st);
  };
}
