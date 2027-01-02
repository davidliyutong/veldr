// Project Search's machine side (docs/features/41-project-search.md): a
// search of the contents of the files below a directory, as VS Code's
// search view does, backed by the plugin's native Rust N-API search engine
// (`plugins/search/native/`, loaded via the unified plugin native loader).
// Results are bounded (maxResults matches, previews of 250 code points around
// the match), and a search that stopped early says why (truncated, reason).
// At most four run at once on a machine; one that finds no free place within
// 3 s fails with busy.
import { walkQueue } from '../../../backend/machine/sys/project.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { Pending } from '../../../backend/shared/lib/wait.ts';
import { defineMachine } from '../../../backend/machine/feature.ts';
import { cursorProblem, MAX_GLOBS, MAX_QUERY, MAX_RESULTS, searchProtocol, type SearchParams } from '../protocol.ts';
import { assertSearchNativeAddon, type SearchNativeAddon, type SearchResult } from './native.ts';
import { DEFAULT_RESULTS, splitGlobs, type Query } from './query.ts';

export interface SearchMachineOptions {
  /** How long a search may run; what it found by then is its result (30 s). */
  timeoutMs?: number;
  /** The searches at once (4), and how long one waits for a place (3 s). */
  maxSearches?: number;
  slotWaitMs?: number;
  /** Optional native addon override (tests only). */
  nativeAddon?: SearchNativeAddon;
  /** Optional limit overrides for testing. */
  maxFileSize?: number;
  maxFiles?: number;
  maxLineBytes?: number;
}

/** How long past its time limit a search may take to stop by itself. */
const STOP_GRACE_MS = 1000;

/** p checked, its directory expanded. The search itself looks at the
 * directory: on a stalled mount that call may never return. */
export function check(p: SearchParams, expand: (p: string) => string): Query {
  const bytes = (s = '') => Buffer.byteLength(s);
  if (!p.query || bytes(p.query) > MAX_QUERY || p.query.includes('\0'))
    throw new Fail('bad_params', 400, `query of 1 to ${MAX_QUERY} bytes required`);
  if (/[\r\n]/.test(p.query)) throw new Fail('bad_params', 400, 'a query is one line');
  if (bytes(p.include) > MAX_GLOBS || bytes(p.exclude) > MAX_GLOBS || `${p.include ?? ''}${p.exclude ?? ''}`.includes('\0'))
    throw new Fail('bad_params', 400, `patterns of at most ${MAX_GLOBS} bytes`);
  if (!p.dir || p.dir.includes('\0')) throw new Fail('bad_params', 400, 'no directory');
  if (p.cursor) {
    const why = cursorProblem(p.cursor);
    if (why) throw new Fail('bad_params', 400, why);
  }
  const dir = expand(p.dir);
  const limit = Math.min(p.maxResults && p.maxResults > 0 ? p.maxResults : DEFAULT_RESULTS, MAX_RESULTS);
  return { ...p, dir, includes: splitGlobs(p.include), excludes: splitGlobs(p.exclude), limit };
}

const CODED_ERROR_RE = /^\[([a-z_]+)\] ([\s\S]*)$/;

function mapNativeError(err: unknown): never {
  if (err instanceof Fail) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  const m = CODED_ERROR_RE.exec(msg);
  if (m) {
    const [, code, detail] = m;
    if (code === 'bad_regex') throw new Fail('bad_regex', 400, detail, { detail });
    if (code === 'cancelled') throw new Fail('cancelled', 400, detail);
    if (code === 'not_found') throw new Fail('not_found', 404, detail);
    if (code === 'not_dir') throw new Fail('not_dir', 400, detail);
    if (code === 'denied') throw new Fail('denied', 403, detail);
    if (code === 'busy') throw new Fail('busy', 503, detail);
    throw new Fail(code || 'failed', 400, detail, { detail });
  }
  throw new Fail('failed', 400, msg, { detail: msg });
}

/** Runs a search through the verified native search addon. It answers once
 * the signal aborts or the time is up, though the search may still be in a
 * filesystem call; pending counts it until it has ended. */
export async function runSearch(
  q: Query,
  o: {
    addon: SearchNativeAddon;
    timeoutMs: number;
    signal: AbortSignal;
    pending?: Pending;
    maxFileSize?: number;
    maxFiles?: number;
    maxLineBytes?: number;
  },
): Promise<SearchResult> {
  const addon = assertSearchNativeAddon(o.addon);
  const token = new addon.SearchCancelToken();
  const overdue = new AbortController();
  const timer = setTimeout(() => overdue.abort(), o.timeoutMs + STOP_GRACE_MS);
  try {
    const res = await (o.pending ?? new Pending()).run(
      () =>
        addon.searchProject(
          {
            dir: q.dir,
            query: q.query,
            regex: !!q.regex,
            caseSensitive: !!q.caseSensitive,
            wholeWord: !!q.wholeWord,
            noIgnore: !!q.noIgnore,
            includes: q.includes,
            excludes: q.excludes,
            maxResults: q.limit,
            timeoutMs: Math.max(0, Math.floor(o.timeoutMs)),
            ...(o.maxFileSize !== undefined && { maxFileSize: o.maxFileSize }),
            ...(o.maxFiles !== undefined && { maxFiles: o.maxFiles }),
            ...(o.maxLineBytes !== undefined && { maxLineBytes: o.maxLineBytes }),
            ...(q.cursor !== undefined && { cursor: q.cursor }),
          },
          token,
        ),
      AbortSignal.any([o.signal, overdue.signal]),
    );
    return { ...res, dir: q.dir };
  } catch (err) {
    if (o.signal.aborted) {
      token.cancel();
      throw new Fail('cancelled', 400, 'the search was given up');
    }
    if (overdue.signal.aborted) return { ...token.expire(), dir: q.dir };
    mapNativeError(err);
  } finally {
    clearTimeout(timer);
  }
}

export function searchMachine(o: SearchMachineOptions = {}) {
  return defineMachine(searchProtocol, (env) => {
    const search = walkQueue(o.maxSearches ?? 4, o.slotWaitMs ?? 3000, 503);
    const getAddon = () => {
      if (o.nativeAddon) return assertSearchNativeAddon(o.nativeAddon);
      if (!env.loadNativeAddon) throw new Error('Search native addon loader is unavailable in this host context');
      return assertSearchNativeAddon(env.loadNativeAddon<SearchNativeAddon>());
    };
    return {
      actions: {
        // The search ends when the hub gives up on it (ctx.signal).
        search: (p, ctx) =>
          search(ctx.signal, (pending) => {
            const q = check(p, ctx.expand);
            return runSearch(q, {
              addon: getAddon(),
              timeoutMs: o.timeoutMs ?? 30_000,
              signal: ctx.signal,
              pending,
              maxFileSize: o.maxFileSize,
              maxFiles: o.maxFiles,
              maxLineBytes: o.maxLineBytes,
            });
          }),
      },
    };
  });
}

export { searchMachine as createPlugin };
