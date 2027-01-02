// Archive creation remains a streaming ZIP operation. The native node
// handles individual files without loading the extension runtime.
import type { Stats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { posix } from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { ZipFile } from 'yazl';
import { NotRegular, openRegular as openRegularStat } from '#shared/host/regular.ts';
import { write } from '#shared/lib/streamio.ts';
import { ChunkWriter, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Conn } from './stream.ts';
const { basename, extname, join } = posix;

/** Bounds the paths of one archive. */
const MAX_ARCHIVE_PATHS = 1000;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const fail = (e: unknown): Reply => ({ ok: false, error: message(e) });

/** Opens a regular file to read it: a FIFO, a device or a socket at the
 * path is refused (the open itself does not wait for a FIFO's writer). */
export async function openRegular(path: string): Promise<{ fh: fsp.FileHandle; fi: Stats }> {
  try {
    const { fh, stat } = await openRegularStat(path);
    return { fh, fi: stat };
  } catch (e) {
    if (e instanceof NotRegular) {
      if (e.isDir) {
        const err = new Error(`${path} is a directory`) as NodeJS.ErrnoException;
        err.code = 'EISDIR';
        throw err;
      }
      throw new Error(`${path} is not a regular file`);
    }
    throw e;
  }
}

/** The names of roots at the archive's root: their base names, a repeated
 * one with -1, -2… before its extension. */
export function archiveNames(roots: string[]): string[] {
  const taken = new Set<string>();
  return roots.map((r) => {
    let base = basename(r);
    if (base === '' || base === '/' || base === '.') base = 'root';
    let ext = extname(base);
    if (ext === base) ext = '';
    const stem = base.slice(0, base.length - ext.length);
    let name = base;
    for (let n = 1; taken.has(name); n++) name = `${stem}-${n}${ext}`;
    taken.add(name);
    return name;
  });
}

/** fs.archive: the paths as one zip, each at the archive's root under its
 * base name, directories with everything below them. The paths named are
 * followed when they are links; links below them are stored as links.
 * Irregular files and anything unreadable are left out. Nothing is written
 * on the machine; the walk stops when the stream fails (the browser went
 * away). With chunked the archive is framed, and its end marked once it is
 * complete. expand resolves the paths. */
export async function serveArchive(conn: Conn, h: Header, expand: (p: string) => string): Promise<void> {
  const st = conn.stream;
  const paths = h.paths ?? [];
  if (paths.length === 0 || paths.length > MAX_ARCHIVE_PATHS)
    return writeLine(st, fail(`archive: between 1 and ${MAX_ARCHIVE_PATHS} paths`));
  const roots: string[] = [];
  for (const p of paths) {
    try {
      const full = expand(p);
      await fsp.stat(full);
      roots.push(full);
    } catch (e) {
      return writeLine(st, fail(e));
    }
  }
  await writeLine(st, { ok: true });
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  const ac = new AbortController();
  const stop = () => {
    ac.abort();
    output.destroy();
  };
  st.once('close', stop);
  output.once('close', () => ac.abort());
  if (st.destroyed) stop();
  let failed: unknown = null;
  const out = (async () => {
    const cw = h.chunked ? new ChunkWriter(st) : null;
    try {
      for await (const b of output) {
        if (cw) await cw.write(b as Buffer);
        else await write(st, b as Buffer);
      }
      if (cw) await cw.finish();
    } catch (e) {
      failed = e;
      output.destroy();
    }
  })();
  zip.on('error', (e: unknown) => {
    failed ??= e;
    output.destroy(e as Error);
  });
  try {
    const names = archiveNames(roots);
    for (let i = 0; i < roots.length && !ac.signal.aborted; i++) await addTree(zip, roots[i], names[i], ac.signal);
    if (!ac.signal.aborted) zip.end();
    await out;
    if (failed) throw failed;
  } finally {
    st.off('close', stop);
    stop();
  }
}

/** Adds root and everything below it under name, until signal ends. */
async function addTree(zip: ZipFile, root: string, name: string, signal: AbortSignal): Promise<void> {
  let walkRoot = root;
  try {
    walkRoot = await fsp.realpath(root);
  } catch {
    // as named
  }
  const visit = async (p: string, entry: string, fi: Stats): Promise<void> => {
    if (signal.aborted) return;
    const mtime = fi.mtime;
    if (fi.isDirectory()) {
      zip.addEmptyDirectory(entry + '/', { mtime, mode: fi.mode });
      let names: string[];
      try {
        names = (await fsp.readdir(p)).sort();
      } catch {
        return; // unreadable: left out
      }
      for (const c of names) {
        if (signal.aborted) return;
        const cp = join(p, c);
        let cfi: Stats;
        try {
          cfi = await fsp.lstat(cp);
        } catch {
          continue;
        }
        await visit(cp, `${entry}/${c}`, cfi);
      }
    } else if (fi.isSymbolicLink()) {
      let target: string;
      try {
        target = await fsp.readlink(p);
      } catch {
        return;
      }
      zip.addBuffer(Buffer.from(target), entry, { mtime, mode: fi.mode, compress: false });
    } else if (fi.isFile()) {
      zip.addReadStreamLazy(entry, { mtime, mode: fi.mode, compressionLevel: 1 }, (cb) => cb(null, readQuietly(p, signal)));
    }
  };
  let fi: Stats;
  try {
    fi = await fsp.lstat(walkRoot);
  } catch {
    return;
  }
  await visit(walkRoot, name, fi);
}

/** A file's bytes; one that cannot be read, or is no longer a regular file
 * (a FIFO swapped in), ends early instead of failing the archive (the
 * entry is cut short). */
function readQuietly(p: string, signal: AbortSignal): Readable {
  const out = new PassThrough();
  if (signal.aborted) return out.end();
  const stop = () => out.destroy();
  signal.addEventListener('abort', stop, { once: true });
  out.once('close', () => signal.removeEventListener('abort', stop));
  openRegular(p).then(
    ({ fh }) => {
      if (signal.aborted || out.destroyed) return void fh.close().catch(() => {});
      const r = fh.createReadStream({ highWaterMark: 256 << 10 });
      out.once('close', () => r.destroy());
      r.on('error', () => out.end());
      r.pipe(out);
    },
    () => out.end(),
  );
  return out;
}
