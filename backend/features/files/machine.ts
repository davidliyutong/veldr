// The file explorer's machine side (docs/features/28-file-explorer.md,
// protocol.ts): the changes the explorer makes (new files and folders,
// rename and move without replacing anything, copies, the trash, permanent
// removal, saving an editor's text with a check that nobody changed the
// file since it was loaded, uploads), the stat of the directories it shows,
// what a selection holds (Properties, machine/usage.ts) and showing a path
// in the system's file manager. Every path goes through
// the agent's expansion, and nothing touches the root, the home directory
// or what holds it, or the agent's data directory (#machine/guard.ts).
import { closeSync, lstatSync, mkdirSync, openSync, statSync, type Stats } from 'node:fs';
import { rm, stat as statAsync } from 'node:fs/promises';
import { posix } from 'node:path';
import { Fail } from '#shared/lib/fail.ts';
import { Pending } from '#shared/lib/wait.ts';
import { ChunkReader, MAX_HEADER_LINE, writeLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { DirWatches, type DirWatchesOptions } from '#machine/dirwatch.ts';
import { refusal } from '#machine/dispatch.ts';
import { defineMachine, type ActionContext, type ActionStream } from '#machine/feature.ts';
import { Guard, codeOf, errCode, holds, within } from '#machine/guard.ts';
import { renameNoReplace } from '#machine/sys/fs.ts';
import { LeasedUploadStore } from '#machine/uploads.ts';
import { MAX_UPLOAD, MAX_WRITE, filesProtocol, watchCommand, type Entry, type FindResult, type Result, type Usage } from './protocol.ts';
import { Revealer, revealCommand } from './machine/reveal.ts';
import {
  STAGING_RETENTION_MS,
  checkUploadReplaceTarget,
  copyInto,
  precondition,
  pruneStaged,
  receive,
  saveErr,
  target,
  uploadFile,
  writeFile,
  type Fill,
  type Source,
} from './machine/save.ts';
import { Stater } from './machine/stat.ts';
import { findFiles, type FindOptions } from './machine/find.ts';
import { trash, trashInfoOf, unlinkTrashInfo } from './machine/trash.ts';
import { copyTree, exists, moveNoReplace, removeTree } from './machine/tree.ts';
import { measure, type UsageOptions } from './machine/usage.ts';
import { WatchSession } from './machine/watch.ts';

const { basename, dirname, extname, join } = posix;

/** Bounds the paths of one trash, remove, move or copy. */
export const MAX_PATHS = 1000;
/** Expanded yamux receive window for bulk file uploads/writes (4 MiB). */
const BULK_STREAM_WINDOW = 4 << 20;

export interface FilesOptions {
  /** How long a stat waits for its paths. */
  statWaitMs?: number;
  /** The stats running at once. */
  maxStatting?: number;
  stat?: (p: string) => Promise<Stats>;
  /** Renames without replacing (machine/sys renameNoReplace). */
  rename?: (from: string, to: string) => void;
  /** Writes a save's text into its file. */
  fill?: Fill;
  /** How long a reveal waits for its command, and how many at once. */
  revealWaitMs?: number;
  maxRevealing?: number;
  revealCommand?: (os: string, p: string, dir: boolean) => string[] | null;
  /** The system whose trash and file manager are used. */
  platform?: string;
  /** $XDG_DATA_HOME, whose Trash is the home trash off macOS (default: the
   * agent's environment's). */
  dataHome?: string;
  /** How long a broken-off upload's staged file is kept. */
  stagingRetentionMs?: number;
  /** Maximum save body size in bytes (default MAX_WRITE; injectable for tests). */
  maxWrite?: number;
  /** Maximum upload body size in bytes (default MAX_UPLOAD; injectable for tests). */
  maxUpload?: number;
  /** How many files.find walks run at once, each until the calls it
   * started returned, and how long extras wait for a slot. */
  maxFinding?: number;
  findSlotWaitMs?: number;
  /** Override files.find implementation (tests). */
  find?: (o: FindOptions) => Promise<FindResult>;
  /** How many files.usage walks run at once (Properties), each until the
   * calls it started returned. */
  maxMeasuring?: number;
  /** Override files.usage implementation (tests). */
  measure?: (o: UsageOptions) => Promise<Usage>;
  /** How files.watch watches directories (tests). */
  watch?: DirWatchesOptions;
}

/** Bounds the event lines a watch stream holds while the hub does not
 * read them: past it the stream ends (the hub opens it again). */
export const MAX_WATCH_BACKLOG = 1024;

/** Bounds concurrent walks (files.find, files.usage) on one machine node. */
class FindGate {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly max: number;
  private readonly what: string;
  private readonly many: string;

  constructor(max: number, what = 'file search', many = 'file searches') {
    this.max = Math.max(1, max);
    this.what = what;
    this.many = many;
  }

  async take(waitMs: number, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new Fail('cancelled', 400, `${this.what} cancelled`);
    const release = () => {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    };
    if (this.active < this.max) {
      this.active++;
      return release;
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        clearTimeout(t);
        signal.removeEventListener('abort', cancel);
        resolve(release);
      };
      const leave = () => {
        const i = this.waiting.indexOf(grant);
        if (i >= 0) this.waiting.splice(i, 1);
      };
      const t = setTimeout(() => {
        leave();
        signal.removeEventListener('abort', cancel);
        reject(new Fail('busy', 429, `${this.max} ${this.many} are in progress`));
      }, waitMs);
      const cancel = () => {
        clearTimeout(t);
        leave();
        reject(new Fail('cancelled', 400, `${this.what} cancelled`));
      };
      this.waiting.push(grant);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }
}

/** Exposes received chunks as a Source without allocating a contiguous copy
 * via Buffer.concat, keeping peak memory to 1x payload during in-place writes. */
function chunksSource(parts: readonly Buffer[], size: number): Source {
  let idx = 0;
  let base = 0;
  return {
    size,
    async read(buf, pos) {
      if (pos < 0 || pos >= size || buf.length === 0) return 0;
      if (pos < base) {
        idx = 0;
        base = 0;
      }
      while (idx < parts.length && base + parts[idx]!.length <= pos) {
        base += parts[idx]!.length;
        idx++;
      }
      let written = 0;
      let i = idx;
      let b = base;
      while (written < buf.length && i < parts.length) {
        const part = parts[i]!;
        const start = Math.max(0, pos + written - b);
        written += part.copy(buf, written, start, Math.min(part.length, start + (buf.length - written)));
        b += part.length;
        i++;
      }
      return written;
    },
  };
}

/** A Result's paths, left out when there are none. */
const made = (paths: string[], failed?: Record<string, string>): Result => ({
  ...(paths.length ? { paths } : {}),
  ...(failed && Object.keys(failed).length ? { failed } : {}),
});

export const filesMachine = (o: FilesOptions = {}) =>
  defineMachine(filesProtocol, (env) => {
    const stater = new Stater({ waitMs: o.statWaitMs ?? 10_000, max: o.maxStatting ?? 8, stat: o.stat ?? ((p) => statAsync(p)) });
    const platform = o.platform ?? process.platform;
    const revealer = new Revealer({
      waitMs: o.revealWaitMs ?? 10_000,
      max: o.maxRevealing ?? 4,
      command: o.revealCommand ?? revealCommand,
      os: platform,
    });
    const rename = o.rename ?? renameNoReplace;
    const fill = o.fill ?? copyInto;
    const maxWrite = o.maxWrite ?? MAX_WRITE;
    const maxUpload = o.maxUpload ?? MAX_UPLOAD;
    const findGate = new FindGate(o.maxFinding ?? 4);
    const findWaitMs = o.findSlotWaitMs ?? 3_000;
    const runFind = o.find ?? findFiles;
    const usageGate = new FindGate(o.maxMeasuring ?? 2, 'folder measurement', 'folder measurements');
    const runMeasure = o.measure ?? measure;
    const guardOf = (ctx: ActionContext) => new Guard({ home: ctx.home, base: ctx.base, expand: ctx.expand });
    // Shared by every watch stream of the agent (machine/watch.ts).
    const dirWatches = new DirWatches(o.watch);
    const uploadStore = env.uploads ?? new LeasedUploadStore({ hostDir: env.host, baseDir: env.base, logger: env.logger });

    /** Runs f on every path: the paths it made, and the codes of those it
     * failed on. One path that fails alone fails the action. */
    const each = async (paths: string[], f: (p: string) => Promise<string> | string): Promise<Result> => {
      if (paths.length === 0 || paths.length > MAX_PATHS) throw new Fail('bad_params', 400, `between 1 and ${MAX_PATHS} paths`);
      const out: string[] = [];
      const failed: Record<string, string> = {};
      for (const p of paths) {
        try {
          const m = await f(p);
          if (m) out.push(m);
        } catch (e) {
          if (paths.length === 1) throw codeOf(e);
          failed[p] = codeOf(e).code;
        }
      }
      return made(out, failed);
    };

    /** Gives a path a new name or place; never replaces what is there.
     * Across file systems it is a copy and a removal. */
    const renameTo = async (g: Guard, from: string, to: string, signal: AbortSignal): Promise<string> => {
      const src = g.resolve(from);
      const dst = g.resolve(to);
      if (src === dst) return dst;
      if (within(dst, src) || holds(src, dirname(dst))) throw new Fail('bad_params', 400, `cannot move ${src} into itself`);
      try {
        await moveNoReplace(signal, src, dst, rename);
      } catch (e) {
        throw codeOf(e);
      }
      return dst;
    };

    /** The first free name in dir for a copy of base: base, then "stem
     * copy.ext", "stem copy 2.ext"… */
    const copyName = (dir: string, base: string): string => {
      let ext = extname(base);
      if (ext === base) ext = '';
      const stem = base.slice(0, base.length - ext.length);
      for (let i = 0; i < 1000; i++) {
        const name = i === 0 ? base : i === 1 ? `${stem} copy${ext}` : `${stem} copy ${i}${ext}`;
        const p = join(dir, name);
        if (!exists(p)) return p;
      }
      throw new Fail('exists', 409, `no free name for ${base}`);
    };

    /** Answers a streaming action's second line. */
    const answer = (s: ActionStream, r: Result | Fail): Promise<void> =>
      writeLine(s.stream, r instanceof Fail ? refusal(r) : ({ ok: true, plugin: r } satisfies Reply));

    return {
      housekeep: (now) => pruneStaged(env.base, now, o.stagingRetentionMs ?? STAGING_RETENTION_MS),
      close: () => dirWatches.close(),
      actions: {
        stat: (p, ctx) => stater.stat(p.paths, (x) => ctx.expand(x), ctx.signal),

        find: async (p, ctx) => {
          const release = await findGate.take(findWaitMs, ctx.signal);
          const pending = new Pending();
          try {
            return await runFind({
              dir: ctx.expand(p.dir),
              query: p.query,
              limit: p.limit,
              match: p.match,
              regex: p.regex,
              hidden: p.hidden,
              exclude: p.exclude,
              signal: ctx.signal,
              pending,
            });
          } finally {
            // As a Properties walk's: its place is free once its calls
            // returned (machine/find.ts).
            void pending.idle().then(release);
          }
        },

        usage: async (p, ctx) => {
          // Read-only, as the stat and find are: every path goes through the
          // guard's expansion (no refusal of the home directory or the root,
          // which a stat answers too); what is below is walked on the
          // machine, bounded (machine/usage.ts).
          const g = guardOf(ctx);
          const paths = p.paths.map((x) => g.expand(x));
          const release = await usageGate.take(findWaitMs, ctx.signal);
          const pending = new Pending();
          try {
            const r = await runMeasure({ paths, signal: ctx.signal, pending });
            // Nobody waits for it anymore: no answer to write.
            if (ctx.signal.aborted) throw new Fail('cancelled', 400, 'folder measurement cancelled');
            return r;
          } finally {
            // A call a dead mount does not answer holds its thread after the
            // walk answered: its place is free once its calls returned, so
            // the threads walks hold stay bounded.
            void pending.idle().then(release);
          }
        },

        mkdir: (p, ctx) => {
          // A taken name fails, or with unique the folder gets the first
          // free name-1, name-2… (a folder uploaded beside one of its name).
          const abs = guardOf(ctx).resolve(p.path);
          for (let i = 0; i < 1000; i++) {
            const q = i > 0 ? `${abs}-${i}` : abs;
            try {
              mkdirSync(q, 0o755);
              return made([q]);
            } catch (e) {
              if (!p.unique || errCode(e) !== 'EEXIST') throw codeOf(e);
            }
          }
          throw new Fail('exists', 409, `no free name for ${abs}`);
        },

        mkdirs: (p, ctx) => {
          // Folders with the folders that lead to them; one there already
          // is fine (the folders of an upload), a file in the way is exists.
          const g = guardOf(ctx);
          return each(p.paths, (x) => {
            const abs = g.resolve(x);
            try {
              mkdirSync(abs, { recursive: true, mode: 0o755 });
              if (!statSync(abs).isDirectory()) throw new Fail('exists', 409, `${abs} is not a directory`);
            } catch (e) {
              if (errCode(e) === 'ENOTDIR') throw new Fail('exists', 409, (e as Error).message);
              throw codeOf(e);
            }
            return abs;
          });
        },

        create: (p, ctx) => {
          const abs = guardOf(ctx).resolve(p.path);
          try {
            closeSync(openSync(abs, 'wx', 0o644));
          } catch (e) {
            throw codeOf(e);
          }
          return made([abs]);
        },

        rename: async (p, ctx) => made([await renameTo(guardOf(ctx), p.path, p.to, ctx.signal)]),

        move: async (p, ctx) => {
          const g = guardOf(ctx);
          const d = g.expand(p.dir);
          return each(p.paths, (src) => renameTo(g, src, join(d, basename(posix.normalize(src))), ctx.signal));
        },

        copy: async (p, ctx) => {
          // Copies into dir under their own names, or "name copy", "name copy
          // 2"… when those are taken (a copy into the same directory).
          const g = guardOf(ctx);
          const d = g.expand(p.dir);
          return each(p.paths, async (x) => {
            const src = g.resolve(x);
            if (holds(src, d)) throw new Fail('bad_params', 400, `cannot copy ${src} into itself`);
            const dst = copyName(d, basename(src));
            // dir may be a link: where the copy lands is checked too.
            g.resolve(dst);
            const { made: was, error } = await copyTree(ctx.signal, src, dst);
            if (error) {
              // The partial copy, never what was there.
              if (was) await rm(dst, { recursive: true, force: true });
              throw codeOf(error);
            }
            return dst;
          });
        },

        trash: (p, ctx) => {
          const g = guardOf(ctx);
          return each(p.paths, (x) => {
            const abs = g.resolve(x);
            lstatSync(abs);
            return trash(abs, ctx.home, { platform, dataHome: o.dataHome ?? ctx.environ().XDG_DATA_HOME });
          });
        },

        untrash: (p, ctx) => {
          const g = guardOf(ctx);
          if (p.paths.length !== p.dests.length) throw new Fail('bad_params', 400, 'as many dests as paths');
          // each calls back for every path, in order.
          let i = 0;
          return each(p.paths, async (x) => {
            const to = p.dests[i++];
            let info = trashInfoOf(g.resolve(x), g.resolve(to));
            // The info file is changed as any path is: never a protected one.
            if (info)
              try {
                info = g.resolve(info);
              } catch {
                info = undefined;
              }
            const back = await renameTo(g, x, to, ctx.signal);
            if (info) unlinkTrashInfo(info);
            return back;
          });
        },

        remove: (p, ctx) => {
          const g = guardOf(ctx);
          return each(p.paths, async (x) => {
            const abs = g.resolve(x);
            lstatSync(abs);
            await removeTree(ctx.signal, abs);
            return '';
          });
        },

        write: async (p, ctx, s) => {
          // The reply, then the text as chunks, then a line with the result.
          // The file must be as the editor loaded it unless force; through a
          // link its target is written (the link stays). Every chunk is
          // received before the file is opened and written in place without a
          // contiguous Buffer.concat copy.
          const g = guardOf(ctx);
          const abs = g.resolveSave(await target(g.resolveSave(p.path)));
          const w = { expect: p.expect, force: p.force };
          await precondition(abs, w);
          s.stream.growWindow?.(BULK_STREAM_WINDOW);
          await s.reply();
          const parts: Buffer[] = [];
          let size = 0;
          try {
            await receive(new ChunkReader(s.reader), maxWrite, (b) => {
              if (b.length > 0) {
                parts.push(b);
                size += b.length;
              }
            });
          } catch (e) {
            return answer(s, codeOf(e));
          }
          let e: Entry;
          try {
            e = await writeFile(abs, chunksSource(parts, size), w, fill);
          } catch (err) {
            return answer(s, saveErr(err));
          }
          return answer(s, { paths: [abs], entry: e });
        },

        upload: async (p, ctx, s) => {
          // A free name (path, else name-1.ext…), or with replace written
          // there (through a link its target: atomically swapped in place for
          // single-link files, or rewritten in place for hard-linked /
          // read-only-dir files). Delegated to the unified LeasedUploadStore so
          // leased uploads survive disconnects and node restarts, and earlyReply
          // hubs stop streaming immediately on ENOSPC.
          const g = guardOf(ctx);
          let abs = g.resolve(p.path);
          const replace = p.mode ? p.mode === 'overwrite' : Boolean(p.replace);
          if (replace) {
            abs = g.resolve(await target(abs));
            await checkUploadReplaceTarget(abs);
          }
          let replied = false;
          let e: Entry;
          try {
            e = await uploadFile({
              base: ctx.base,
              pending: ctx.host,
              store: ctx.uploads ?? uploadStore,
              path: abs,
              chunks: new ChunkReader(s.reader),
              limit: maxUpload,
              replace: p.replace,
              mode: p.mode,
              mtimeMs: p.mtimeMs,
              uploadId: p.uploadId,
              offset: p.offset,
              totalBytes: p.totalBytes,
              sourceFingerprint: p.sourceFingerprint,
              prefixCheckCancelled: p.verifyPrefix ? () => s.stream.destroyed : undefined,
              earlyReply: p.earlyReply,
              onReady: async (lease) => {
                s.stream.growWindow?.(BULK_STREAM_WINDOW);
                await s.reply(lease ? { upload: lease } : undefined);
                replied = true;
              },
              rename,
              fill,
              checkDir: (p2) => void g.resolve(p2),
            });
          } catch (err) {
            const fail = saveErr(err);
            if (!replied) throw fail;
            return answer(s, fail).catch(() => {});
          }
          return answer(s, { paths: [e.path], entry: e });
        },

        uploadQuery: async (p, ctx) => {
          const store = ctx.uploads ?? uploadStore;
          const lease = await store.query(p.uploadId, ctx.host);
          return { lease };
        },

        uploadAbort: async (p, ctx) => {
          const store = ctx.uploads ?? uploadStore;
          const removed = await store.abort(p.uploadId, ctx.host);
          return { removed };
        },

        watch: async (_p, ctx, s) => {
          // The reply, then command lines from the hub and event lines to
          // it until either side closes the stream; nothing the stream
          // watched outlives it.
          await s.reply();
          let backlog = 0;
          let chain = Promise.resolve();
          const stop = () => void s.stream.destroy();
          const session = new WatchSession({
            dirs: dirWatches,
            expand: (x) => ctx.expand(x),
            stat: async (x) => (await stater.stat([x], (y) => ctx.expand(y), ctx.signal))[0],
            send: (ev) => {
              if (++backlog > MAX_WATCH_BACKLOG) return stop();
              chain = chain
                .then(() => writeLine(s.stream, ev))
                .then(
                  () => void backlog--,
                  () => void stop(),
                );
            },
          });
          ctx.signal.addEventListener('abort', stop, { once: true });
          try {
            for (;;) {
              const raw = JSON.parse(await s.reader.line(MAX_HEADER_LINE)) as unknown;
              const cmd = watchCommand.safeParse(raw);
              if (!cmd.success) break;
              for (const x of cmd.data.remove ?? []) session.remove(x);
              for (const x of cmd.data.add ?? []) void session.add(x);
            }
          } catch {
            // The stream ended, or the hub wrote what is no command.
          } finally {
            ctx.signal.removeEventListener('abort', stop);
            session.close();
          }
        },

        reveal: async (p, ctx) => {
          // Changes nothing, so what changes refuse (the home directory, the
          // data directory) can be shown, as their stat is answered.
          const abs = guardOf(ctx).expand(p.path);
          try {
            lstatSync(abs);
          } catch (e) {
            throw codeOf(e);
          }
          let dir = false;
          try {
            dir = statSync(abs).isDirectory();
          } catch {
            // a dangling link: its folder
          }
          await revealer.reveal(abs, dir, ctx.environ(), ctx.signal);
          return made([abs]);
        },
      },
    };
  });
