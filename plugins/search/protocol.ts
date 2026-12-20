// Project Search's action on a machine
// (docs/features/41-project-search.md), as the machine side serves it
// (features/search/machine): a search of the contents of the files below a
// directory, with ripgrep when the machine has it and a walker of the
// agent's own otherwise. The agent stops a search after 30 s and answers
// what it found; it runs at most 4 at once (busy). The hub passes the
// result on to the page as the agent wrote it: a loose object, typed, whose
// members a later agent adds still reach the page.
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';

/** Bounds a query and the include or exclude patterns, in bytes (the
 * agent's limits); the matches a search may ask for. */
export const MAX_QUERY = 2000;
export const MAX_GLOBS = 4000;
export const MAX_RESULTS = 5000;

/** How long a search may take: the agent's 30 s and the transfer of what
 * it found. */
export const SEARCH_MS = 45_000;

/** A search's parameters (the agent's Params). */
export const searchParams = z.object({
  /** The directory searched ("~" and relative paths from home). */
  dir: z.string(),
  query: z.string(),
  regex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
  /** Also search files excluded by ignore files (.gitignore, .ignore,
   * .rgignore) and default ignored folders such as node_modules. Version
   * control folders (.git, .hg, ...) remain skipped. */
  noIgnore: z.boolean().optional(),
  /** Comma-separated glob patterns, as VS Code's files to include and to
   * exclude. */
  include: z.string().optional(),
  exclude: z.string().optional(),
  /** The most matches (the agent's 2000 when absent). */
  maxResults: z.int().optional(),
});
export type SearchParams = z.infer<typeof searchParams>;

/** A line with matches: line and col 1-based (col in UTF-16 code units);
 * ranges are the matches in preview, [start, end); a node of v0.7 or
 * earlier sends null for none, which the page gets as []. */
const match = z.looseObject({
  line: z.number(),
  col: z.number(),
  preview: z.string(),
  ranges: z
    .array(z.tuple([z.number(), z.number()]))
    .nullable()
    .transform((r) => r ?? []),
});

export const searchResult = z.looseObject({
  /** "rg" or "builtin". */
  engine: z.string(),
  /** The directory searched, absolute. */
  dir: z.string(),
  files: z.array(z.looseObject({ path: z.string(), matches: z.array(match) })),
  matchCount: z.number(),
  truncated: z.boolean().optional(),
  /** Why the search stopped early: max_results, timeout, max_files, rules or long_line. */
  reason: z.string().optional(),
  /** Match lines skipped because they exceeded MAX_RG_LINE (e.g. minified files). */
  skippedLongLines: z.int().optional(),
});

export const searchProtocol = defineProtocol('search', {
  search: { params: searchParams, result: searchResult, timeoutMs: SEARCH_MS },
});

/** Public HTTP/protocol error codes emitted by the project search feature. */
export const ERROR_CODES = [
  'bad_params',
  'bad_regex',
  'bad_request',
  'busy',
  'cancelled',
  'denied',
  'failed',
  'not_dir',
  'not_found',
  'timeout',
] as const;
