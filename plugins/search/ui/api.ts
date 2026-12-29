// Project Search's request to the hub (plugins/search): a search
// of the files below a directory of a machine.
import { answer, ApiError, failureOf, jsonInit, makeErrorText, request } from '@host/http';

/** Resume position from a previous search page. */
export interface SearchCursor {
  path: string;
  line: number;
}

/** What a search looks for (the agent's search.Params). */
export interface SearchParams {
  dir: string;
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** Also search files excluded by .gitignore / ignore files and
   * default ignored folders such as node_modules (VCS dirs stay skipped). */
  noIgnore?: boolean;
  /** Comma-separated glob patterns, as VS Code's files to include and to
   * exclude. */
  include?: string;
  exclude?: string;
  maxResults?: number;
  cursor?: SearchCursor;
}

/** A line with matches: line and col are 1-based (col in UTF-16 code
 * units, as editors count); ranges are the matches in preview, [start,
 * end) in its characters. */
export interface SearchMatch {
  line: number;
  col: number;
  preview: string;
  ranges: Array<[number, number]>;
}

/** A file with matches; path is relative to the directory searched. */
export interface SearchFile {
  path: string;
  matches: SearchMatch[];
}

export interface SearchResult {
  /** "native" (the plugin's Rust N-API search engine). */
  engine: string;
  /** The directory searched, absolute. */
  dir: string;
  files: SearchFile[];
  matchCount: number;
  truncated?: boolean;
  /** Why the search stopped early: max_results, timeout, max_files, rules or long_line. */
  reason?: string;
  /** Match lines skipped because they exceeded MAX_LINE (e.g. minified files). */
  skippedLongLines?: number;
  /** Present when more matches may follow; pass as `cursor` to load the next page. */
  nextCursor?: SearchCursor;
}

export class SearchError extends ApiError {
  constructor(code: string, message: string, detail?: string) {
    super(code, message, 0, detail);
    this.name = 'SearchError';
  }
}

/** A failure as the user reads it; a refused regular expression says why
 * (the failure's detail: the engine's words). */
export const errorText = makeErrorText(SearchError, 'search.error');

/** Runs a search on machine m; signal cancels it (the machine stops it). */
export async function search(m: string, p: SearchParams, signal?: AbortSignal): Promise<SearchResult> {
  const r = await request(`/api/m/${encodeURIComponent(m)}/p/search/search`, {
    ...jsonInit('POST', p),
    signal,
  });
  return answer<SearchResult>(
    r,
    failureOf((code, message, _status, detail) => new SearchError(code, message, detail)),
  );
}
