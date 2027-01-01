// Project Search's hub side (docs/features/41-project-search.md):
//
//   - POST /api/m/:id/p/search/search {dir, query, regex, caseSensitive,
//     wholeWord, noIgnore, include, exclude, maxResults}: the files below dir
//     of the machine with their matching lines, the engine that ran and
//     whether the search stopped early, as the machine's agent answered.
//
// A POST for the length of its query and patterns; it only reads, so it is
// not mutating. A search the machine does not answer in time is a 504
// timeout; the machine stops it when the request ends.
//
// Exclude local hub secrets before the walk so they cannot spend the
// search budget. Check the results again for hard links elsewhere.
import { manifest } from '../manifest.gen.ts';
import { declarations } from './declarations.ts';
import { posix } from 'node:path';
import { z } from '../../../backend/shared/vendor/zod.ts';
import {
  HubFileAction,
  hubStateExcludes,
  isLocalHubPathDenied,
  localHubReadDenier,
  type HubReadScope,
} from '../../../backend/plugin-api/access.ts';
import { machineReply } from '../../../backend/plugin-api/http.ts';
import { defineExtensionPlugin } from '../../../backend/plugin-api/plugin.ts';
import { Fail, forbidden } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import {
  cursorProblem,
  MAX_CURSOR_LINE,
  MAX_GLOBS,
  MAX_QUERY,
  MAX_RESULTS,
  SEARCH_MS,
  searchCursor,
  searchProtocol,
  type searchResult,
  type SearchParams,
} from '../protocol.ts';

/** Bounds a search's JSON. */
export const MAX_BODY = 16 << 10;

export interface SearchOptions {
  /** How long the machine may take (SEARCH_MS). */
  timeoutMs?: number;
}

const str = z.string().optional();
const flag = z.boolean().optional();

/** A search's body: members it does not know are ignored; what is empty or
 * false is left out of the parameters. */
const body = z
  .object({
    dir: str,
    query: str,
    regex: flag,
    caseSensitive: flag,
    wholeWord: flag,
    noIgnore: flag,
    include: str,
    exclude: str,
    maxResults: z.int().optional(),
    cursor: searchCursor.optional(),
  })
  .transform((b): SearchParams => {
    const p: SearchParams = { dir: b.dir ?? '', query: b.query ?? '' };
    if (b.regex) p.regex = true;
    if (b.caseSensitive) p.caseSensitive = true;
    if (b.wholeWord) p.wholeWord = true;
    if (b.noIgnore) p.noIgnore = true;
    if (b.include) p.include = b.include;
    if (b.exclude) p.exclude = b.exclude;
    if (b.maxResults) p.maxResults = b.maxResults;
    if (b.cursor) p.cursor = b.cursor;
    return p;
  });

/** Why p is not a search, or undefined: the answer's message. */
export function problem(p: SearchParams): string | undefined {
  const bytes = (s = '') => Buffer.byteLength(s);
  if (!p.query || bytes(p.query) > MAX_QUERY || /[\0\r\n]/.test(p.query)) return 'a query of one line, 1 to 2000 bytes';
  if (!p.dir || p.dir.includes('\0')) return 'dir required';
  if (bytes(p.include) > MAX_GLOBS || bytes(p.exclude) > MAX_GLOBS) return 'patterns of at most 4000 bytes';
  if ((p.maxResults ?? 0) < 0 || (p.maxResults ?? 0) > MAX_RESULTS) return 'maxResults between 0 and 5000';
  if (p.cursor) {
    const why = cursorProblem(p.cursor);
    if (why) return why;
  }
  return undefined;
}

/** A search's parameters from a request's body; bad_request (400) for a
 * body that is too large, not JSON, not a search's or not one to run. */
export async function searchOf(req: Request): Promise<SearchParams> {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(await readBody(req, MAX_BODY)).toString('utf8'));
  } catch (e) {
    throw new Fail('bad_request', 400, (e as Error).message);
  }
  const r = body.safeParse(raw);
  if (!r.success) throw new Fail('bad_request', 400, r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  const why = problem(r.data);
  if (why) throw new Fail('bad_request', 400, why);
  return r.data;
}

/** The exclude patterns with extra ones first, so the machine's bound on
 * the number of patterns never drops them; bad_request (400) when they no
 * longer fit the machine's bound together: the hub's are never left out. */
export function withExcludes(exclude: string | undefined, extra: readonly string[]): string | undefined {
  if (extra.length === 0) return exclude;
  const all = [...extra, ...(exclude ? [exclude] : [])].join(',');
  if (Buffer.byteLength(all) > MAX_GLOBS) throw new Fail('bad_request', 400, 'the exclude patterns are too long here');
  return all;
}

type SearchAnswer = z.infer<typeof searchResult>;

/** The answer without the files denied names (paths relative to its dir),
 * and how many it left out. With one left out, the match count is the kept
 * files' own, never the answer's less theirs (which would tell how many
 * matched past their previews). */
export function withoutDenied(r: SearchAnswer, denied: ((abs: string) => boolean) | undefined): { answer: SearchAnswer; dropped: number } {
  if (!denied) return { answer: r, dropped: 0 };
  const files = r.files.filter((f) => !denied(posix.join(r.dir, f.path)));
  const dropped = r.files.length - files.length;
  const cursorDenied = !!r.nextCursor && denied(posix.join(r.dir, r.nextCursor.path));
  if (dropped === 0 && !cursorDenied) return { answer: r, dropped };
  const nextCursor = cursorDenied && r.nextCursor ? { path: r.nextCursor.path, line: MAX_CURSOR_LINE } : r.nextCursor;
  if (dropped === 0) return { answer: { ...r, nextCursor }, dropped };
  const matchCount = files.reduce((n, f) => n + f.matches.reduce((k, m) => k + (m.ranges.length || 1), 0), 0);
  return { answer: { ...r, files, matchCount, ...(nextCursor ? { nextCursor } : {}) }, dropped };
}

export const searchPlugin = (o: SearchOptions = {}) =>
  defineExtensionPlugin(manifest, declarations, (ctx) => {
    const limit = o.timeoutMs ?? SEARCH_MS;
    ctx.http.machine.post('/search', async (c) => {
      const p = await searchOf(c.req.raw);
      const scope: HubReadScope = { machine: c.var.machine, settingsPath: ctx.settings.path };
      const refuse = () => {
        ctx.audit.log(c.var.who, 'denied.hub_file', { machine: c.var.machine.id, path: p.dir });
        return forbidden();
      };
      if (isLocalHubPathDenied({ ...scope, action: HubFileAction.Read, paths: [p.dir] })) throw refuse();
      const extra = hubStateExcludes({ ...scope, dir: p.dir });
      if (!extra) throw refuse();
      const exclude = withExcludes(p.exclude, extra);
      if (exclude !== undefined) p.exclude = exclude;
      return machineReply(c, async (signal) => {
        const deadline = AbortSignal.timeout(limit);
        try {
          // The session's own limit comes after the deadline: the deadline
          // is what answers timeout.
          const r = await ctx.call(c.var.machine, searchProtocol, 'search', p, {
            signal: AbortSignal.any([signal, deadline]),
            timeoutMs: limit + 5_000,
          });
          const { answer, dropped } = withoutDenied(r, localHubReadDenier(scope));
          if (dropped > 0) ctx.audit.log(c.var.who, 'denied.hub_file', { machine: c.var.machine.id, path: p.dir, files: dropped });
          return answer;
        } catch (e) {
          if (deadline.aborted) throw new Fail('timeout', 504, 'the machine did not answer in time');
          throw e;
        }
      });
    });
  });

export { searchPlugin as createPlugin };
