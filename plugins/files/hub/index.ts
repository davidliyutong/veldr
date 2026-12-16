// The optional file explorer and editor. The transfers plugin serves raw file routes.
import { z } from '../../../backend/shared/vendor/zod.ts';
import type { Reply } from '../../../backend/shared/proto/agentproto/index.ts';
import type { ParamsOf } from '../../../backend/shared/proto/protocol.ts';
import { open } from '../../../backend/kernel/agent.ts';
import type { AuditFields } from '../../../backend/kernel/audit.ts';
import { defineFeature } from '../../../backend/kernel/feature.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import { assertLocalHubPathAllowed, HubFileAction, localHubReadDenier } from '../../../backend/kernel/access/hubstate.ts';
import { jsonBody } from '../../../backend/kernel/http/app.ts';
import { sendChunks } from '../../../backend/kernel/http/body.ts';
import type { Ctx } from '../../../backend/kernel/http/env.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';
import type { AgentStream } from '../../../backend/kernel/machines/transport/session.ts';
import {
  CHANGES,
  MAX_FIND_LIMIT,
  MAX_STAT,
  MAX_UPLOAD,
  ERROR_CODES,
  MAX_USAGE_PATHS,
  MAX_WRITE,
  WS_EVENTS,
  entry,
  filesProtocol,
  result,
  type Change,
  type Entry,
  type Result,
} from '../protocol.ts';
import { excludeProblem, settings } from '../shared/settings.ts';
import { watchPaths } from '../../../backend/kernel/pathWatches.ts';
import { FileWatches } from './watch.ts';
import {
  UPLOAD_ID_RE,
  type ResumableMeta,
  parseResumableMeta,
  uploadFailure,
  remapUploadFail,
  contentLength,
  wholeNumber,
} from '../../../backend/kernel/http/upload.ts';
import { copyFile } from '../../../backend/kernel/http/fileCopy.ts';

/** How long a stat or a listing may take (a machine that does not answer). */
const STAT_MS = 20_000;
/** Bounds the JSON of a change. */
const MAX_BODY = 1 << 20;
/** Bounds a save, its text sent and its answer. */
const WRITE_MS = 2 * 60_000;

const noStore = (c: Ctx) => c.header('Cache-Control', 'no-store');
const queryOf = (c: Ctx) => new URL(c.req.url).searchParams;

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
  const sha256 = q.get('sha256');
  if (sha256 !== null && !/^[0-9a-f]{64}$/.test(sha256)) throw new Fail('bad_request', 400, 'invalid sha256');
  return { path, expect: { path, exists: true, size, mtime, ...(sha256 ? { sha256 } : {}) } };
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
  action: 'write' | 'writeChecked' | 'upload',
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
    if (action === 'writeChecked' && e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message))
      throw new Fail('outdated', 400, "the machine's node cannot verify file digests");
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

      const watches = watchPaths(ctx, 'paths', FileWatches, (m, signal) => open(m, filesProtocol, 'watch', {}, { signal }));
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
        const denied = localHubReadDenier({ machine: c.var.machine, settingsPath: ctx.settings.path });
        noStore(c);
        return c.json(denied ? { ...res, matches: res.matches.filter((m) => !denied(m.path)) } : res);
      });

      // The selection can exceed the URL limit. Abort the walk with the request.
      api.post('/usage', jsonBody(z.object({ paths: z.array(z.string()).optional() }), { limit: MAX_BODY }), async (c) => {
        const { paths = [] } = c.req.valid('json');
        if (paths.length === 0 || paths.length > MAX_USAGE_PATHS || paths.some((p) => !p || p.includes('\0')))
          throw new Fail('bad_request', 400, `between 1 and ${MAX_USAGE_PATHS} paths`);
        assertLocalHubPathAllowed({
          machine: c.var.machine,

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

          action: HubFileAction.Write,
          paths: [p.path],
          settingsPath: ctx.settings.path,
        });
        if (size > maxWrite) throw new Fail('too_large', 413, `more than ${maxWrite} bytes`);
        let r: Result;
        try {
          r = await send(
            c.var.machine,
            p.expect?.sha256 ? 'writeChecked' : 'write',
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

            action: HubFileAction.Upload,
            paths: [path],
            settingsPath: ctx.settings.path,
          });
          return copyFile(
            ctx,
            c,
            { from, fromPath, offset, maxUpload, uploadId, sourceFingerprint },
            async (opened, effectiveFp, options) => {
              c.var.audit.size = opened.stat.size;
              const params = {
                path,
                ...(replace ? { replace: true } : {}),
                earlyReply: true,
                ...(uploadId ? { uploadId, offset, totalBytes: opened.stat.size } : {}),
                ...(effectiveFp ? { sourceFingerprint: effectiveFp } : {}),
                ...(offset > 0 ? { verifyPrefix: true } : {}),
              };
              try {
                const { result: init, conn } = await open(c.var.machine, filesProtocol, 'upload', params, options);
                return { conn, offset: init.upload?.offset, prefix: init.upload?.prefixSha256 };
              } catch (e) {
                remapUploadFail(e);
              }
            },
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
      api.get('/uploads/:uploadId', async (c) => {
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
