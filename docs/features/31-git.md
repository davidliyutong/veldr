# 31 · Git

## Context

Reviewing what coding agents changed, staging part of it, committing and switching branches is most of the review. VS Code panes ([05](05-vscode-panes.md)) have Source Control and Git Graph, but code-server is slow to start and takes a pane's room; the plugin sidebar ([27](27-plugins.md)) and Monaco's diff editor ([28](28-file-explorer.md)) do it lighter.

## Goals / non-goals

Goals: VS Code's Source Control and the Git Graph extension in one, for the repository of the focused pane's directory on any machine: branches, fetch/pull/push, staging and discarding files and selected ranges, commits, a graph with Git Graph's actions (merge, rebase, cherry-pick, revert, reset, tags, stashes), diffs in Monaco with the working tree editable, Git colors in the file explorer.

Non-goals: interactive rebase, three-way conflict resolution, credentials typed in the UI, submodule management, blame.

## Design

Plugin `git`, on by default: a right-sidebar panel (`view.panel.git`), the pane kinds `graph` (`git.graph`) and `diff`. Code: `web/src/plugins/git`, `backend/features/git/hub.ts`, `backend/features/git/machine.ts` and `machine/`. Settings (`git.*`) and the reads and changes are listed in [reference.md](../reference.md).

### Machine side

- Every action runs the user's `git` (`machine/run.ts`), whose hooks, credential helpers and configuration their terminals use, with an argument vector the agent builds: no shell, no option from the request. Paths come after `--` as literal pathspecs (`:(literal)`, not `GIT_LITERAL_PATHSPECS`, which hooks would inherit); revisions, ref names and remotes are checked (`machine/check.ts`).
- The environment drops `GIT_*` variables (except ssh and author/committer ones) and askpass, so nothing points git at another repository, configuration or program. git runs without a terminal and `GIT_TERMINAL_PROMPT=0`, so an action that needs credentials fails with `auth_required` and the UI says to run it in a terminal.
- Reads change nothing (`GIT_OPTIONAL_LOCKS=0`) and run no file system monitor, textconv, external diff or maintenance; clean filters still run, as with a shell prompt's `git status`. `blob` reads the working tree inside the repository only (at most 8 MiB, a binary file with its contents' SHA-256, `digest`). `raw` sends a file's bytes of the index, HEAD or a revision (at most 64 MiB, `tooLarge` above) after a reply with the blob's object id and size, as `git cat-file` prints them: git is held back while the hub has not taken them, and its run ends when the hub closes the stream or after 120 s; nothing follows for the blob the hub says its client holds. `watch` returns tokens from stats of the git directory, without running git.
- Bounds: a timeout per run (process group killed then, or when the hub closes the request), a limit of runs per machine (`busy`), capped output and inputs.
- Folders of many repositories (`machine/repos.ts`): `repos` lists the repositories below a directory in none, breadth first by their `.git` entry without running git, not entering a repository found, a link, a dot directory (unless asked) or a build or cache directory (`node_modules`, `.venv`, `venv`, `target`, `dist`, `build`, `.cache`, `__pycache__`, `Pods`, `DerivedData`); 3 levels by default (4 at most), 4000 directories looked at, 256 repositories (512 at most), `truncated` when a bound stopped it. `summaries` counts staged, unstaged, untracked and conflicted files of up to 64 repositories with a status without ignored files, three at a time, all within 20 s; a repository that cannot be counted has its code in `error`. `repo`'s search for nested repositories skips the same directories, stops at 8 levels, 4000 directories and 256 repositories, and says `nestedTruncated` when it stopped early; `nestedKinds` says what each one's `.git` is: a directory of its own (`repo`), a file naming a git directory with a common one (`worktree`, a linked worktree) or one in a parent's `.git/modules` (`submodule`). Either search reads a folder's names a batch at a time, with a reader of its own (`backend/machine/sys/dirnames.ts`), no more of them than the directories it may still look at, plus one: a folder within that is taken whole in name order, a larger one in such chunks.

### Hub side

Reads are `GET /api/m/{id}/p/git/<action>` (`summaries`, whose list of repositories may not fit a URL, a `POST` with a JSON body, open to viewers like the other reads), changes `POST` with a JSON body, forwarded to the agent's `plugin` op. Changes are mutating routes, refused below `operate` and audited as `git.<action>` and `git.<action>.done` with targets and path count, never a patch or message. Identical reads within a short time share one run; any change through the hub drops them. `GET /api/m/{id}/p/git/raw` answers with a file's bytes as the file route answers with the working tree's (typed by its extension, `nosniff`, a sandboxing CSP except for PDFs), streamed and not kept, its `ETag` the blob's object id, so a client that holds that blob gets `304`. `blob` and `raw` refuse a file of the hub's own state on its host as the file routes do (`features/files/guard.ts`).

### Panel

`GitPanel.tsx`, laid out as VS Code's Source Control view.

- The repository is the focused pane's directory's, kept while a pane without one has the focus; a picker when repositories are nested, with a note when the search for them stopped at its bounds; never another machine's or workspace's. View state is kept per repository (`memory.ts`).
- The picker's rows (`repoItems` in `pickers.tsx`) name each repository by its folder beside its path from the outermost one (that one's own, `~` for home, and the branch where the panel read it), the full path as the tooltip; the search matches name and path. The outermost comes first, the others under **Worktrees**, **Nested Repositories** and **Submodules** with an icon of their own, as `nestedKinds` or their own reading (git directory and common directory) say. A narrow list cuts the path first and at its start (`clipStart` of `components/Picker.tsx`, which never cuts a label before its description), so the end that tells `.worktrees/speedup` from `.worktrees/latent-pose` stays.
- Sync, Pull, Push and Fetch never pick a remote silently. `git.autoFetch` is off by default because a fetch runs programs the repository's configuration names without a click.
- Stage, unstage and discard update optimistically, serialized per repository and reconciled with `status`; Stage All names the changed paths when there are conflicts, so conflicts are not marked resolved. Discarding asks, then closes panes showing those files.
- With the AI assistant on, the commit box's Generate writes a message from the staged changes in the format, language and size of Settings › AI assistant › Commit messages, optionally following the branch's recent commits ([43](43-ai-assistant.md)).
- Refresh (`state.ts`), without a watcher on the machine: while the repository is shown and the page visible, the page polls `watch`, reads `status` when a token moved and at least periodically (working tree edits move none); activity, including a terminal there ending a command or an agent turn, speeds it up, slow reads push it apart.

### Graph and diff panes

- `GraphPane.tsx`: lanes computed in the browser by a pure function (`graph.ts`), since filters and pages change there, testable on its own (`gitGraph.test.ts`); paged commits with badges, search, a branch filter, details (`GraphDetail.tsx`), comparisons and Git Graph's context menus.
- `DiffPane.tsx`: Monaco's diff editor in modes `worktree` (editable), `staged`, `commit` and `compare`. Collapsing unchanged regions (on by default) and inline or side by side (side by side by default) are the UI settings `git.diffCollapseUnchanged` and `git.diffInline` (`diffPrefs.ts`), which the diff toolbar's buttons set: the client's own hub keeps them (`owner: 'ui'`, the desktop app's built-in hub), so one choice holds in every window, a remote hub's too, and after a restart, and open diffs follow a change as the hub pushes it; a change the hub refuses (a viewer's) holds in that window until it reloads. The AI review's cards (`DiffReview.tsx`) follow the pane's. The working tree side saves through the file explorer's write with the size and time `blob` returned, so a file changed meanwhile is never overwritten. Selected ranges become a unified patch (`patch.ts`) for `applyPatch`, applied only if the file is unchanged.
- Beside each change, Monaco's diff gutter holds Revert (→ side by side, a discard icon inline, in the working tree); the pane adds **Stage Change** in a diff of the working tree (not of an untracked file, staged whole with Stage File) and **Unstage Change** in the index's, and Stage or Unstage Selected Ranges beside a selection of changes, as VS Code's Source Control does. Monaco's API has no menus: `monaco.ts` (`addDiffGutterActions`) adds commands to its own registry (`MenuId.DiffEditorHunkToolbar`, `DiffEditorSelectionToolbar`; types in `monacoMenus.d.ts`) shown by the fragment of the right side's model URI (`#stage`, `#unstage`), and a viewer's diffs have no gutter (`renderGutterMenu`). A change becomes the patch of the whole change (`changePatch`), applied as the selected ranges are.
- Binary files (`BinaryDiff.tsx`) are not compared as text. An image or a PDF (the types the media cache keeps, [06](06-quick-look-and-files.md)), also one too large to compare as text, is shown as each version has it: side by side, each under its name (Index, Working Tree, HEAD, a commit, its parent) and size, two PDFs scrolling together; inline, two images crossfaded with a slider and two PDFs switched with their names. A file one side does not have shows the other alone, marked added or deleted. The working tree's version comes from the file route through the media cache, followed as a preview's; the others from `raw`, cached by their URL and verified with their blob's ETag whenever the diff reads its sides again (the index or HEAD moved); one over 64 MiB is said too large. Any other binary file shows each version's size and whether its contents changed (sizes, else `blob`'s digests). Ranges, the gutter and folding do not apply: the toolbar stages and unstages the whole file, and Discard File discards it after asking, as the panel does.
- `git.mixedLineEndings` (shared with the explorer's editor): `keep` saves each line with its own ending (`web/src/eol.ts`) and builds range patches from the bytes; `unify` is Monaco's behavior; `readOnly` locks the working tree side.
- The explorer's colors (`decorations.ts`, `follow.ts`, `summaries.ts`) cover the repositories it shows; its editor's quick diff compares with the index. A repository a shown (expanded) directory is in is watched as the panel's is. One shown only as a collapsed row or inside one (nested in a watched repository, or found by `repos` below a shown folder in none, kept a minute) has its changes counted with `summaries`, 64 a request, one request at a time per machine, every 30 s while the page is visible and on the explorer's Refresh; its row takes the color of a conflict, a change or untracked files, from the count or from a status read before, whichever is newer. A search that stopped at its bounds is said under the explorer's rows. An agent of an earlier release, without `repos` or `summaries` (`bad_params` "unknown action"), is remembered for 10 minutes: no search below folders in none, and the collapsed nested repositories are watched instead.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| go-git or libgit2 on machines | Another git with its own gaps (hooks, credential helpers, worktrees, config). |
| A generic "run git with these arguments" route | Options such as `--upload-pack`, `-c` or `--exec` run programs. |
| A watcher on machines pushing changes | Needs an owner and limits; polling stops with the view, terminal events say when to look. |
| Credentials typed into the UI | Secrets would cross the hub; the terminal beside the panel is where git can ask. |
| How diffs show kept in `localStorage` | One choice per origin: each remote hub's windows (an origin and partition of their own) kept another, and other windows did not follow a change. |
| Stage and Unstage of a change as widgets of the pane's own | Monaco's gutter already shows Revert beside each change, side by side and inline, where VS Code shows Stage too; widgets of the pane's own would sit elsewhere and clash with the AI review's chips and glyphs. |

## Failure modes

- No git: `git_missing`. Missing credentials: `auth_required`. Diverged pull: `diverged`, the toast suggests Pull (Rebase).
- Conflicts: files under Merge Changes, a banner offers Abort and Continue.
- A hanging git (hook, slow remote): killed at its timeout or when the browser goes away; slow status backs the polls off.
- A range patch git refuses: `git_failed`, both sides re-read.
- Machine offline: polls retry; a failure is never remembered as "no repository".
- Too many repositories below a folder: the first ones found (shallowest first) show their status and a note under the explorer's rows says so; expanding a folder in no repository searches below it again.

## Security

git runs with the user's permissions, as in a terminal; [SECURITY.md](../../SECURITY.md) ("Git from the browser") lists the guardrails above: fixed argument vectors, literal paths, checked names, no prompts, audited mutating routes, reads that run nothing the repository configures except clean filters (also for a viewer), bounds. `git.autoFetch` is the one way a fetch's configured programs run without a click.

## Testing

- `backend/features/git/machine.test.ts`, `machine/check.test.ts`, `machine/run.test.ts`: argument checks, every action against real repositories, a fake git for timeouts and limits, hooks, monitor and textconv configuration.
- `backend/features/git/git.test.ts`: routes, audit, guards; `raw`'s headers, `304`, `404` and `413`, and the hub's own state refused to `blob` and `raw`. `machine.test.ts` (`a file's bytes (raw)`): each version's bytes and object id, nothing after the reply for the blob held, the working tree refused, a run ended with its stream (extended), the size bound (extended).
- `spec/vectors/git/range-patches.json`, run by `web/src/__tests__/gitPatch.test.ts` and applied with git by `machine.test.ts`; `web/src/__tests__/git*.test.ts` (`gitExplorer.test.ts`: folders of repositories in the explorer, agents of earlier releases; `gitDiff.test.ts`: collapsing and inline as the settings say, set by the toolbar for every diff, pushed from another window, held when refused; Stage and Unstage of a change and of selected ranges from the gutter, none for a commit, an untracked file or a viewer; `gitBinaryDiff.test.ts`: images and PDFs of each mode from the file and raw routes, side by side and inline, added and deleted files, versions verified when the repository moves, too large to preview, other binary files' sizes and changes, whole-file stage and discard; `gitPatch.test.ts`: a gutter's change as a line change and its patch; `gitPanel.test.ts`: the picker's rows of many worktrees and nested repositories), `picker.test.ts` (descriptions cut at their start, an item's tooltip), `eol.test.ts`.
