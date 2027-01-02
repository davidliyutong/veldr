# 41 · Project Search

A **Search** panel in the right sidebar, as VS Code's search view, over the folder of the focused pane on its machine.

## Context

The files are on remote machines, so the search runs there and only its result crosses the ssh link. Searches run off the node's event-loop thread via the search plugin's own native Rust N-API addon (`plugins/search/native/`).

## Decisions

Only the active panel plugin listens for file changes and owns the window’s ignore override. Deactivation drops transient results and preserves the query and history for the next activation.

Find in Folder keeps the selected machine with the directory. Activity during a read leaves a pending refresh even if the read succeeds.

### In-process native Rust search engine

Project Search embeds `ignore`, `grep-searcher`, and `regex` directly in `plugins/search/native/` (declared via `"native": { "rust": "native", "targets": ["machine"] }` and loaded through the unified plugin native loader). Rejected: spawning an external `rg` subprocess with a JS `re2js` fallback walker (external binary presence varied across machines, older `rg` versions diverged on word-boundary half-assertions, and the JS fallback required duplicating ignore/matching/excerpt logic on the main thread) and `grep -rn` or `git grep` (`grep` differs between GNU and BSD and `git grep` searches only repositories).

### Linear-time matching and word-boundary semantics

Project Search (`plugins/search/native/`), in-document preview/conversation find (`textFind`), and Monaco editor find (`monacoFind`) share the same outer word-boundary contract so a query returns the same matches whether run across a project or inside an open file:

- **Whole-word boundaries**: A match stands as a whole word iff neither the code point immediately before its start nor the code point immediately after its end is a Unicode word character (UAX #18 Annex C `\w`: alphabetic characters, combining marks `\p{M}`, decimal digits `\p{Nd}`, connector punctuation `\p{Pc}` including `_`, and join controls `U+200C`/`U+200D`; superscripts/other numbers `\p{No}`, CJK punctuation, em-dashes, non-breaking spaces, and emoji are boundaries). Boundaries are compiled into the expression with zero-width half-assertions (`\b{start-half}` / `\b{end-half}`) rather than post-filtered so symbol-only queries (`++` in `a+++`), adjacent separator-delimited words (`a,a,a`), mixed-punctuation queries, and regex alternations/quantifiers (`foo|foobar`, `f.*`) match consistently.
- **Unicode, invalid UTF-8, and validation**: Queries match in Unicode mode (intact surrogate pairs and Unicode simple case folding such as `K`/`k`/`K` and astral letter pairs) with linear-time regex execution (lookaround and backreferences are refused as `bad_regex`). Regex queries are validated standalone before applying whole-word wrappers so unbalanced syntax cannot be masked. Invalid UTF-8 bytes map 1:1 to `U+FFFD` when computing UTF-16 columns and preview ranges, and files sort in deterministic UTF-8 raw byte order.
- **Line endings and zero-length matches**: Project Search treats both `\r\n` and `\n` as line terminators and drops zero-length matches (as does read-only `textFind`).

Deliberate differences across find surfaces:

- **Regex dialect**: Project Search enforces linear-time Rust `regex` without lookaround or backreferences (`bad_regex`) and treats user-written `\w`/`\b` as Unicode-aware. In-document find (`textFind` and Monaco) uses JavaScript `/gmu` RegExp, which allows lookaround/backreferences and keeps `\w`/`\b` ASCII-only.
- **Monaco interactive editor find**: Retains zero-length regex matches (such as `^` or `$`) and supports multiline regexes (`\n`, `\r`, `\W`) so Replace and Replace All can prefix/suffix lines or span line breaks.

- **Expressions that also match nothing**: empty matches are dropped, but they must not hide text the expression matches as well: `^(|foo)$` finds `foo`, as ripgrep does.

### Which ignore files apply

- `.gitignore` applies as in Git and ripgrep up to the boundary of a repository (a directory with `.git`, which is a file in worktrees and submodules): a search below a repository's root also reads the files between the two, and a nested repository starts without the outer rules. Unlike ripgrep, a `.gitignore` in the searched folder applies outside a repository too.
- `.ignore` and `.rgignore` are not Git's, so they carry on into nested repositories. As in ripgrep, a `.rgignore` at any depth outranks every `.ignore`, and that every `.gitignore`.
- Outside a repository, no ignore file above the searched folder is read, of any kind. Rejected: ripgrep's reading of `.ignore` up to the file system's root, because a forgotten file in the home directory would silently empty every search below it.
- Git's `info/exclude` and global excludes are not read.
- Past the limits on ignore rules the search stops and answers `rules`. Rejected: going on without the remaining rules, which presents ignored files as results.

### Paginated, not streamed

Each request returns one bounded page of whole matching lines in deterministic UTF-8 path order, together with a stateless `nextCursor` (`{ path, line }`) when the page filled up before the end of the tree, and immediately releases its machine slot and thread. Scrolling near the end of the panel fetches the next page using `cursor`; the walker prunes subtrees strictly before the cursor while still reading ancestor ignore files, so there is no fixed total result limit across pages. Streaming over a long-lived connection or holding a paused search thread between scrolls was rejected because it would tie up the machine's bounded search slots while the user reads results.

A page still stops early on a time limit, a file count per page, or too many ignore rules and answers what it found marked incomplete (without a continuation cursor); overlong matching lines (minified bundles) are skipped and reported in `skippedLongLines`. Searches per machine are limited, and closing the hub's stream cancels the native search task via its cancellation token.

A search runs on a thread of its own, not on the runtime's shared pool, which also serves the node's file I/O. A filesystem call on a stalled mount cannot be interrupted, so the caller gets what was found once the time is up, while the thread keeps its place until it ends. The places are counted in the addon for the whole process: neither repeated searches nor a restarted plugin worker can accumulate threads, and once all are held the machine answers `busy`.

### The panel

- Keep the option to include ignored files beside the query in both filename and text search. Text search overrides its setting for the session.
- What is searched, the machine and the folder, is in the header's scope row: the machine follows the pane or is pinned; the folder follows the focused pane's or is typed. A pinned machine that is not the one shown has no panes to follow, so its home is searched until a folder is typed.
- Nothing in it assumes the right sidebar (it fills what holds it), so it works the same in a pane or the dock; no result is an empty state, not a line of the status.

### Non-goals

Replacing across files, searching file names, indexing, several machines at once, multi-line matches.

## Invariants

- The machine’s operating-system account sets the outer limit of what a search can read; symlinks and FIFOs are never followed or opened blocking (`O_NONBLOCK | O_NOFOLLOW | O_NOCTTY`).
- Exclude the hub’s local secrets before the walk. Filtering results alone would let a secret match affect the search budget. Refuse a search if the exclusions cannot be represented safely, and check results for hard links.
- Match ranges are in UTF-16 code units, as Monaco counts them (`plugins/search/native/src/excerpt.rs`).
