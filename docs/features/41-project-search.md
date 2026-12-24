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

### Bounded, not streamed

A search stops at a number of matches, a time limit, or a file count and answers what it found marked incomplete; overlong matching lines (minified bundles) are skipped and reported in `skippedLongLines`. A bounded JSON result arrives within the search's time, so streaming was rejected. Searches per machine are limited, and closing the hub's stream cancels the native search task via its cancellation token.

### The panel

- Match Case, Match Whole Word and Use Regular Expression are icon toggles in the query's field, named by their hints, as the find bar's ([52](52-ui-components.md)). Including ignored files overrides a setting for the session and is rarely changed, so it is in the panel's "⋯" and the results' empty-space menu with expanding, collapsing and copying all results. Rejected: a fourth toggle in the field, which crowded it and read as a match option.
- What is searched, the machine and the folder, is in the header's scope row: the machine follows the pane or is pinned; the folder follows the focused pane's or is typed. A pinned machine that is not the one shown has no panes to follow, so its home is searched until a folder is typed.
- Nothing in it assumes the right sidebar (it fills what holds it), so it works the same in a pane or the dock; no result is an empty state, not a line of the status.

### Non-goals

Replacing across files, searching file names, indexing, several machines at once, multi-line matches.

## Invariants

- The machine’s operating-system account sets the outer limit of what a search can read; symlinks and FIFOs are never followed or opened blocking (`O_NONBLOCK | O_NOFOLLOW | O_NOCTTY`).
- Exclude the hub’s local secrets before the walk. Filtering results alone would let a secret match affect the search budget. Refuse a search if the exclusions cannot be represented safely, and check results for hard links.
- Match ranges are in UTF-16 code units, as Monaco counts them (`plugins/search/native/src/excerpt.rs`).
