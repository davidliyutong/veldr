# 41 · Project Search

A **Search** panel in the right sidebar, as VS Code's search view, over the folder of the focused pane on its machine.

## Context

The files are on remote machines, so the search runs there and only its result crosses the ssh link. The walker runs in the node, which serves every hub's terminals on one thread. A search needs `operate`: a viewer only observes ([08](08-web-access-and-security.md)).

## Decisions

### ripgrep when the machine has it, a walker otherwise

ripgrep runs when it is on the agent's `PATH` or shipped by a code-server the agent installed; otherwise a walker of our own gives the same result shape, saying so in the status line (it honors only the top-level `.gitignore`). Rejected: downloading ripgrep to machines (another pinned artifact per platform for a tool many machines have) and `grep -rn` or `git grep` (`grep` differs between GNU and BSD and has no structured output; `git grep` searches only repositories).

### No option from the request or the machine

ripgrep runs without a shell, with the query after `--` and globs as `--glob=<value>`, and without a configuration file (`--no-config`, `RIPGREP_CONFIG_PATH` removed), so no preprocessor (`--pre`) or other option comes from the request or the machine (`machine/rg.ts`).

### Linear-time matching in the walker

The walker matches queries and globs with RE2's syntax (re2js), in time linear in the text, so no viewer's query or pattern can hold the node's thread; backreferences and lookaround, which RE2 lacks as ripgrep's engine does, are refused as `bad_regex`.

### Bounded, not streamed

A search stops at a number of matches, a time limit or (the walker) a number of files and answers what it found marked incomplete; a bounded JSON result arrives within the search's time, so streaming was rejected. Searches per machine are limited, and closing the hub's stream stops one.

### The panel

- Match Case, Match Whole Word and Use Regular Expression are icon toggles in the query's field, named by their hints, as the find bar's ([52](52-ui-components.md)). Including ignored files overrides a setting for the session and is rarely changed, so it is in the panel's "⋯" and the results' empty-space menu with expanding, collapsing and copying all results. Rejected: a fourth toggle in the field, which crowded it and read as a match option.
- What is searched, the machine and the folder, is in the header's scope row: the machine follows the pane or is pinned; the folder follows the focused pane's or is typed. A pinned machine that is not the one shown has no panes to follow, so its home is searched until a folder is typed.
- Nothing in it assumes the right sidebar (it fills what holds it), so it works the same in a pane or the dock; no result is an empty state, not a line of the status.

### Non-goals

Replacing across files, searching file names, indexing, several machines at once, multi-line matches.

## Invariants

- A search reads what the agent's user can read and writes nothing; the route is not mutating, so nothing is audited but a refusal of the hub's state directory.
- On the hub's own machine a search stays out of the hub's state directory as the file routes do: a folder there is refused below `admin`; a search above it always excludes the state directory (an administrator's, its secret files), ahead of the caller's own patterns, so the machine never reads it; a search where the hub cannot (the patterns leave no room, or a pattern cannot name the directory) is refused rather than filtered, as what the machine read would still show in whether it stopped early. The hub filters the answer again for hard links elsewhere.
- Match ranges are in UTF-16 code units, as Monaco counts them (`machine/excerpt.ts`).
