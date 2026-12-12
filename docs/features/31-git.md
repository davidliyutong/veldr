# 31 · Git

VS Code's Source Control and the Git Graph extension in one plugin, for the repository of the focused pane's directory on any machine: reviewing what coding agents changed, staging part of it, committing, and Git Graph's branch actions.

## Context

VS Code panes ([05](05-vscode-panes.md)) have Source Control and Git Graph, but code-server is slow to start and takes a pane's room; the plugin sidebar ([27](27-plugins.md)) and Monaco's diff editor ([28](28-file-explorer.md)) do the review lighter. git runs with the user's permissions, as in a terminal, from requests a browser page makes; [SECURITY.md](../../SECURITY.md) ("Git from the browser") lists the guardrails.

## Decisions

### The user's git, with argument vectors of our own

- Every action runs the machine's `git`, whose hooks, credential helpers, worktrees and configuration the user's terminals use. Rejected: go-git or libgit2, another git with its own gaps in exactly those.
- The machine side builds each argument vector itself: no shell, no option from the request, revisions, ref names and remotes checked (`machine/check.ts`), paths after `--` as `:(literal)` pathspecs. Rejected: a generic "run git with these arguments" route, since options such as `--upload-pack`, `-c` or `--exec` run programs; and `GIT_LITERAL_PATHSPECS`, which hooks would inherit.
- The environment drops the `GIT_*` variables (except ssh's and the author's and committer's) and askpass, so nothing points git at another repository, configuration or program (`machine/run.ts`).

### No credentials in the UI

git runs without a terminal and with `GIT_TERMINAL_PROMPT=0`, so an action that needs credentials fails with `auth_required` and the UI says to run it in a terminal, where git can ask. Rejected: credentials typed into the UI, which would cross the hub.

### Reads run nothing the repository configures

Reads take no optional locks and run no file system monitor, textconv, external diff or maintenance; clean filters still run, as with a shell prompt's `git status`. This holds for a viewer's reads too. A fetch runs programs the repository's configuration names, so `git.autoFetch` is off by default and Sync, Pull, Push and Fetch never pick a remote silently.

### The panel in four tabs

- Changes, History, Stashes and Remotes are tabs with their names and counts. Before, the stashes and remotes were folded sections under the changes and the history was docked at the panel's bottom with a height of its own: three scrollers sharing one narrow panel, each squeezing the others. A tab has the panel's whole height, and the history, a table, can go to the dock. The commit box heads Changes on one line under the message, never wrapping.
- The four tabs are the kit's views ([52](52-ui-components.md#panels)): one dragged out (or Show Separately Below) shows in a section of its own beside the tab shown, as History under Changes, each its own scroller with a share of the height the user sets. A stack is the user's choice, never the default, for the reason the tabs replaced it. Each view owns its part of a header: Changes its Select, Collapse All and list or tree, History its Select, Stashes its New (stash the changes); the panel's own are Graph, Refresh, the busy mark, New Branch where the tab shown has no New, the repository's scope row and the "⋯" of fetch, pull and push.
- The repository and its branch, with how far it is ahead and behind, are in the header's scope row. Choosing a repository there (or opening a submodule's or a nested one's from its row) pins the panel to it until Follow Pane, each panel instance on its own; this replaces remembering a pick among nested repositories, which kept following the pane. Sync, Pull and Push are beside the branch, one click each as in VS Code's status bar; Fetch, Pull and Push with their variants (Rebase, From…, To…, Force) are in the "⋯" and the empty space's menu.
- New Branch, Rename, Tag and Stash ask in a quick input, one line checked as it is typed, under what asked: their dialogs had one or two fields. A tag's message is a second quick input that may stay empty (a lightweight tag). A new branch is checked out, the dialog's default, unless Create Branch Without Checking Out is chosen; stashing takes untracked files too unless Stash Tracked Changes is chosen: each choice the dialog had is a menu item of its own rather than a second field.
- Those six are commands (`git.branch.create`, `git.branch.createNoCheckout`, `git.branch.rename`, `git.tag.create`, `git.stash.push`, `git.stash.pushTracked`; no keys, as VS Code has none for them) on a repository (the `repo` reference of `web/src/objects.ts`), so the palette and a key the user binds reach them and the panel's "⋯" offers them as their items, with why they cannot run (view only, no branch to rename). The panel gives them its repository and names them shortly; the palette says "Git: Create Branch…". Run without one, they act on the repository of the Git panel used last while one is shown (a panel pinned elsewhere means that one), else on the focused pane's directory's, and ask at the top of the window where the palette was. Tags at HEAD come from the panel's "⋯" too. A branch and a tag also take a commit (the `commit` reference): a commit's menu, in the history and in the graph alike, offers Create Branch Here and Create Tag Here as those two commands on it, and ends with the other commands on commits (Hand to Agent, Add to Basket, [07](07-agent-native-workflow.md)), so one commit has one menu wherever it shows.
- Stage and Unstage are commands on Git changes (`git.stage`, `git.unstage`, acting on one or several `gitChange` references of `web/src/objects.ts`; no default keys): the changes list's row menu and a diff pane's menu offer them as their items (with the command's icon, key hint and disabled reason), and run from the palette or a user-bound key without targets they act on the focused working-tree or staged diff pane.
- `@` in the commit message names a file of the repository, a machine or a terminal ([52](52-ui-components.md#lists-dropdowns-and-fields)) and inserts plain text: the file's path in the repository, the machine's name, the text of the terminal's screen (a test run's result). A commit is read in the repository's history long after the terminal and the machine are gone, by people and tools that know no references of ours, so nothing in it points back into the app.
- Changes and History have the selection mode ([52](52-ui-components.md#selection)): the bar's Stage, Unstage and Discard each count the rows they apply to, and Discard asks once; commits selected copy their hashes or subjects.

### What cannot be taken back asks

Force push, aborting a merge, rebase, cherry-pick or revert, and rebasing onto another branch ask whatever `git.confirmSync` says; that setting covers only Pull, Push and Sync. Stage All names the changed paths when there are conflicts, so staging never marks a conflict resolved. Discarding asks.

### Writes never overwrite what changed meanwhile

The diff's working-tree side saves through the file explorer's write with the size and time `blob` returned, so a file changed meanwhile is never overwritten; a selected range becomes a patch applied only if the file is unchanged.

The diff's staged side (`mode: 'staged'`) is editable directly against the index via `writeIndex` (symlinks `120000` and submodules stay read-only):

- **Filter-aware object write outside the lock, CAS inside git's `index.lock`**: the node hashes the new text with `git hash-object -w --stdin --path=<rel>` so repository `.gitattributes` clean filters apply identically to `git add`, then acquires the repository's own `index.lock` (`git rev-parse --git-path index`, compatible with linked worktrees) with `O_CREAT|O_EXCL`. Inside that lock it copies the index to a temporary `GIT_INDEX_FILE`, rejects unmerged entries (`409 conflicts`) and stale `expectedOid` (`409 index_conflict`), updates the entry via `git update-index --index-info`, and commits by `fsync`ing and renaming `index.lock` over `index`. Rejected: comparing `ls-files --stage` outside the lock before calling `update-index`, which left a race where a concurrent `git add` was silently overwritten without returning 409. Transient `409 index_busy` responses back off and retry briefly in the UI; `409 index_conflict` surfaces Reload, Overwrite (`force: true`), and Keep Editing in a `NoticeBar`.
- **Three-state safe worktree sync**: after committing the index, the node reads the working-tree regular file (`openNoLinks`) and keeps the working tree aligned with the edited staged blob when safe — writing directly when the worktree matched the previous index (`synced_equal`), three-way merging with `git merge-file -p` when the file had non-overlapping unstaged edits (`synced_merged`), or leaving the working tree untouched and notifying the user when edits overlap (`index_only_overlap`), the file is gone (`index_only_missing`), or a re-read right before writing detects a concurrent change (`index_only_changed`). The worktree write uses a same-directory temporary file preserving mode, `fsync`, and `rename`; a narrow window remains between the final re-read and `rename` if another process modifies the file at that instant, accepted because conflict-free index commits must not stall on file locks.
- **Dirty staged guards**: unsaved edits to `git-index://` copies survive pane unmount and save via `writeIndex` (never through the file explorer). Clicking hunk/file Unstage auto-saves dirty staged edits first; `git.unstage` refuses dirty staged buffers; committing in Source Control prompts to save any dirty staged working copy in that repository before running `git commit`.

### Followed by push, not by polling every repository

The hub follows the union of the repositories its pages show through one `watchStream` per machine, opened with the first and closed with the last (`watch.ts`). Rejected: watchers for every repository on a machine, which waste handles on trees nobody looks at. Where the stream cannot follow a tree (network mounts, Linux trees past the directory budget, a node without `watchStream`) the page polls instead.

### The diff pane's header

- The diff's mode (Working Tree, Staged, Commit, Compare) is a dropdown in the pane's header: four modes, a set that may grow. Switching keeps the revisions the pane was opened with, and the old path of a file they rename, so a commit's diff can be left for the working tree's or the index's and come back; the index shows its own rename meanwhile. Commit and Compare say why they cannot be chosen in a pane that never had their revisions.
- Its second row (the title again, the changes and their steps, the view's toggles) and its third (Stage File, the ranges' buttons) are in the header, one row ([52](52-ui-components.md#panes)): Save with edits, the mode, Stage or Unstage File and the changes' count and steps stay longest; Discard File, AI review, inline, fold, wrap, reload and open file fold first, into the "⋯".

### A change is staged from beside it

Stage and Unstage of a change sit in Monaco's own diff gutter beside its Revert, as VS Code places them, through Monaco's menu registry (`web/src/plugins/monaco.ts`). The change the cursor is in, or the selected lines that touch changes, also get a small toolbar at that change's first line's end (Stage and Discard, Unstage in the index's diff), and the same items in the editor's menu (`web/src/plugins/git/hunks.ts`). They replace the row of Stage Selected Ranges and Discard Selected Ranges under the header, which acted on lines far from it. The toolbar keeps to the line's end and shows only while the cursor or the selection is on a change, so it stays clear of the AI review's chips at the start of their rows.

### The graph pane's header and rows

- Its search is the app's find bar ([52](52-ui-components.md#lists-dropdowns-and-fields)), with its match count, opened by the find key or its header button; a field always taking a row's room was rejected. The branches shown are a dropdown of several, remote branches a toggle, the stashes a menu, all in the pane's header.
- Its rows stay its own, not the kit's `Table` that the History tab uses: a commit's details (its message, people and files) open under its row, taller than a row, and the Table's windowing needs rows of one height. Rejected: details in a separate area below the list, which loses Git Graph's reading of a commit in place.

### The graph's lanes are computed in the browser

Filters and pages change there, so lanes are a pure function of the page's commits (`graph.ts`).

### Non-goals

Interactive rebase, three-way conflict resolution, submodule management, blame.

## Invariants

- No run of git takes an option, a program or a configuration from the request.
- `blob`, `raw` and `writeIndex` refuse the hub's own state files on its host, as the file routes do (`backend/kernel/access/hubstate.ts`), `writeIndex` enforces `HubFileAction.Write` on `posix.join(repo, path)` and opens the working-tree file without following links, and `raw` is served with `nosniff` and a sandboxing CSP.
- A failed read (machine offline, busy, timeout) is never remembered as "no repository" (`web/src/plugins/git/state.ts`).
- Nodes of earlier releases answer `watchStream`, `repos` and `summaries` with `bad_params` "unknown action"; the UI then polls, and watches collapsed nested repositories instead of counting them.
