# 41 · Project Search

A **Search** panel in the right sidebar, as VS Code's search view, over the folder of the focused pane on its machine.

## Context

The files are on remote machines, so the search runs there and only its result crosses the ssh link. The walker runs in the node, which serves every hub's terminals on one thread.

## Decisions

Only the active panel plugin listens for file changes and owns the window’s ignore override. Deactivation drops transient results and preserves the query and history for the next activation.

The common ignore reader preserves leading spaces, escaped trailing spaces and escaped leading comment and negation markers. A recursive wildcard crosses directory boundaries only as a complete component. The subset does not implement Git character classes or global exclude files.

The fallback shares directory batches and binary detection with [statistics](54-project-statistics.md). Every examined name spends the traversal budget, including ignored names and links. Only accepted files spend its file budget. A timed-out directory or file operation keeps its place until cleanup so repeated timeouts on a stalled mount cannot accumulate workers.

Find in Folder keeps the selected machine with the directory. Activity during a read leaves a pending refresh even if the read succeeds.

### ripgrep when the machine has it, a walker otherwise

ripgrep runs when it is on the agent's `PATH` or shipped by a code-server the agent installed; otherwise a walker of our own gives the same result shape, saying so in the status line (it shares the file finder’s subset of nested `.gitignore` rules, including negation inside traversed directories). Rejected: downloading ripgrep to machines (another pinned artifact per platform for a tool many machines have) and `grep -rn` or `git grep` (`grep` differs between GNU and BSD and has no structured output; `git grep` searches only repositories).

### No option from the request or the machine

ripgrep runs without a shell, with the query after `--` and globs as `--glob=<value>`, and without a configuration file (`--no-config`, `RIPGREP_CONFIG_PATH` removed), so no preprocessor (`--pre`) or other option comes from the request or the machine (`machine/rg.ts`).

### Linear-time matching in the walker

The walker matches queries and globs with RE2's syntax (re2js), in time linear in the text, so no viewer's query or pattern can hold the node's thread; backreferences and lookaround, which RE2 lacks as ripgrep's engine does, are refused as `bad_regex`.

### Matching and word-boundary semantics across engines

Project Search (`rg` and the walker), in-document preview/conversation find (`textFind`), and Monaco editor find (`monacoFind`) share the same outer word-boundary contract so a query returns the same matches whether run across a project or inside an open file:

- **Whole-word boundaries**: A match stands as a whole word iff neither the code point immediately before its start nor the code point immediately after its end is a Unicode word character (UAX #18 Annex C `\w`: alphabetic characters, combining marks `\p{M}`, decimal digits `\p{Nd}`, connector punctuation `\p{Pc}` including `_`, and join controls `U+200C`/`U+200D`; superscripts/other numbers `\p{No}`, CJK punctuation, em-dashes, non-breaking spaces, and emoji are boundaries). Boundaries are compiled into the expression rather than post-filtered so symbol-only queries, mixed-punctuation queries, and regex alternations/quantifiers (such as `foo|foobar` or `f.*`) cannot have later valid matches swallowed by an earlier non-boundary hit. Rejected: Monaco's default ASCII `wordSeparators` post-filter, which treated CJK/Unicode punctuation and emoji as word characters, disabled whole-word filtering on symbol queries, and missed regex backtracking matches.
- **Unicode and validation**: All engines match in Unicode mode (intact surrogate pairs and Unicode simple case folding such as `K`/`k`/`K` and astral letter pairs). Regex queries are validated standalone before applying whole-word wrappers so unbalanced syntax cannot be masked.
- **Line endings and zero-length matches**: Project Search treats both `\r\n` and `\n` as line terminators (`rg --crlf` and the walker's `\r` stripping) and drops zero-length matches (as does read-only `textFind`).

Deliberate and external engine-specific differences:

- **Regex dialect**: Project Search (`rg` and walker) enforces linear-time regexes without lookaround or backreferences (`bad_regex`). In-document find (`textFind` and Monaco) uses JavaScript `/gmu` RegExp, which allows lookaround and backreferences; `^` and `$` match per line (`m`), though JS `$` does not strip `\r` in raw CRLF strings outside Monaco's line model.
- **User-written `\w` and `\b` in regex mode**: ripgrep's Rust regex treats `\w` and `\b` as Unicode-aware, whereas RE2JS and JavaScript `/u` keep `\w` and `\b` ASCII-only (`[A-Za-z0-9_]`); use the Whole Word toggle or explicit `\p{...}` classes for script-independent boundaries.
- **RE2JS `Other_Alphabetic` edge**: RE2JS lacks the named `\p{Alphabetic}` property and approximates it with `\p{L}\p{Nl}`, so rare `Other_Alphabetic` symbols outside general categories `L`/`Nl` (for example `ⓚ` U+24DA) act as boundaries in the walker but as word characters in ripgrep and JS engines.
- **Monaco interactive editor find**: Retains zero-length regex matches (such as `^` or `$`) and supports multiline regexes (`\n`, `\r`, `\W`) so Replace and Replace All can prefix/suffix lines or span line breaks.
- **Remote ripgrep versions**: ripgrep 14+ implements `--word-regexp` with zero-width half-assertions (`\b{start-half}`/`\b{end-half}`), matching adjacent single-separator words (`a,a,a`, `+++`); older binaries may miss adjacent matches. Debian 12’s ripgrep 13 finds all three words in `a,a,a` but only the first and last symbols in `+++`.

### Bounded, not streamed

A search stops at a number of matches, a time limit or (the walker) a number of files and answers what it found marked incomplete; a bounded JSON result arrives within the search's time, so streaming was rejected. Searches per machine are limited, and closing the hub's stream stops one.

### The panel

- Match Case, Match Whole Word and Use Regular Expression are icon toggles in the query's field, named by their hints, as the find bar's ([52](52-ui-components.md)). Including ignored files overrides a setting for the session and is rarely changed, so it is in the panel's "⋯" and the results' empty-space menu with expanding, collapsing and copying all results. Rejected: a fourth toggle in the field, which crowded it and read as a match option.
- What is searched, the machine and the folder, is in the header's scope row: the machine follows the pane or is pinned; the folder follows the focused pane's or is typed. A pinned machine that is not the one shown has no panes to follow, so its home is searched until a folder is typed.
- Nothing in it assumes the right sidebar (it fills what holds it), so it works the same in a pane or the dock; no result is an empty state, not a line of the status.

### Non-goals

Replacing across files, searching file names, indexing, several machines at once, multi-line matches.

## Invariants

- The machine’s operating-system account sets the outer limit of what a search can read.
- Exclude the hub’s local secrets before the walk. Filtering results alone would let a secret match affect the search budget. Refuse a search if the exclusions cannot be represented safely, and check results for hard links.
- Match ranges are in UTF-16 code units, as Monaco counts them (`machine/excerpt.ts`).
