// Type contract for the search plugin's native Rust N-API addon
// (`plugins/search/native/`).

export const SEARCH_NATIVE_ABI_VERSION = 3;

export type Span = [number, number];

export interface SearchCursor {
  path: string;
  line: number;
}

export interface SearchMatch {
  [member: string]: unknown;
  line: number;
  col: number;
  preview: string;
  ranges: Span[];
}

export interface SearchFileMatches {
  [member: string]: unknown;
  path: string;
  matches: SearchMatch[];
}

export interface NativeSearchResult {
  [member: string]: unknown;
  engine: string;
  files: SearchFileMatches[];
  matchCount: number;
  truncated?: boolean;
  reason?: string;
  skippedLongLines?: number;
  nextCursor?: SearchCursor;
}

export interface SearchResult extends NativeSearchResult {
  /** The directory searched, absolute. */
  dir: string;
}

export interface NativeSearchCancelToken {
  cancel(): void;
  /** Gives up on a search that did not stop in time; what it found. */
  expire(): NativeSearchResult;
  readonly isCancelled: boolean;
}

export interface NativeSearchOptions {
  dir: string;
  query: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  noIgnore?: boolean;
  includes?: string[];
  excludes?: string[];
  maxResults: number;
  timeoutMs: number;
  maxFileSize?: number;
  maxFiles?: number;
  maxLineBytes?: number;
  cursor?: SearchCursor;
}

export interface SearchNativeAddon {
  ping(): string;
  abiVersion(): number;
  SearchCancelToken: new () => NativeSearchCancelToken;
  searchProject(options: NativeSearchOptions, token: NativeSearchCancelToken): Promise<NativeSearchResult>;
}

export function assertSearchNativeAddon(mod: unknown): SearchNativeAddon {
  const rec = mod as Partial<SearchNativeAddon> | null | undefined;
  if (
    !rec ||
    typeof rec.ping !== 'function' ||
    typeof rec.abiVersion !== 'function' ||
    typeof rec.SearchCancelToken !== 'function' ||
    typeof rec.searchProject !== 'function'
  ) {
    throw new Error('Search native addon does not export required symbols');
  }
  const got = rec.abiVersion();
  if (got !== SEARCH_NATIVE_ABI_VERSION) {
    throw new Error(`Search native addon ABI mismatch: expected ${SEARCH_NATIVE_ABI_VERSION}, got ${got}`);
  }
  return rec as SearchNativeAddon;
}
