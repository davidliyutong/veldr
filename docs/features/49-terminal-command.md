# 49 · The command in terminals

## Context

A terminal of a machine is where its user works: they `cd` into a project, list it, grep it, and then want the file in front of them in the editor. VS Code's integrated terminal answers that with `code FILE`, its remote CLI first in the terminal's `PATH` and a socket back to the window (`VSCODE_IPC_HOOK_CLI`). Here the terminals run in a terminal core of the instance on the machine ([21](21-terminal-core.md)), the node is a stateless worker several hubs share ([39](39-nodes.md)), and several users of one hub may look at the same terminal ([08](08-web-access-and-security.md#users-and-authorization)); the product's executable was on no machine's `PATH`.

## Goals / non-goals

Goals: `veldr` on `PATH` in the terminals the product starts, at a place that outlives upgrades of the machine build; `veldr open PATH` (and `veldr PATH`) showing files in the editor, and folders in the file explorer, of the window that shows the terminal; relative paths against the shell's directory; a clear failure everywhere else; one user's terminal never opening files in another user's window, and no file shown beyond what the window's user may read; every resource bounded.

Non-goals: editing the user's shell startup files; `PATH` in terminals the product did not start (a login over ssh, a terminal of another program); waiting for the file to close (`code --wait`); creating files that do not exist; opening files of another machine.

## Design

**The command on a machine** (`backend/machine/open.ts`, `links.ts`). Each node of a compiled build makes `<data>/bin/veldr` a POSIX shell script that runs `veldr-$(uname -s)-$(uname -m)` beside it, a link to the node's own executable, as it does for the vault's MCP server (`veldr-mcp`, [30](30-variable-vault.md)): the script stays, the link follows the newest node, and a home that hosts of several platforms share has a link for each ([40](40-shared-homes.md)). Its hello names the directory (`Info.cli_dir`); nodes of earlier releases and nodes run from the sources name none.

**`PATH` in the product's terminals** (`backend/shared/proto/hc/isolate.ts`). The hub already starts each terminal's program through `/usr/bin/env -u HC_SESSION -u HC_SOCKET` ([21](21-terminal-core.md)); with `cli_dir` it starts it through `/bin/sh -c PATH_SCRIPT sh <cli_dir> <program…>` after that, which puts the directory first in the `PATH` the program inherits (unless it is there already) and `exec`s the program, as VS Code's server prepends its remote CLI. Terminals with vault presets get it after their `term-env` trampoline. Clients see the program's argv without that shell (`cleanArgv`, `backend/features/terminals/records.ts`). macOS's login shells keep it after the system's directories (`path_helper` in `/etc/zprofile` reorders `PATH`), so a `veldr` installed there comes first; a shell whose startup files set `PATH` outright drops it (Debian's `/etc/profile` in a login shell does), and a replacement shell herdr-core starts by itself for a kept terminal after it restarts ([21](21-terminal-core.md)) does not get it; the user may put `<data>/bin` on `PATH` themselves.

**`veldr open`** (`backend/hosts/machine/open.ts`, `backend/hosts/bun/main.ts`): `veldr open [-g] [--] PATH...` and, for a first word that names no command, `veldr PATH...`; `-g` takes `:LINE[:COL]` at the end of a path, as `code -g` does. A path is resolved against `$PWD` when it is the process's directory (the name the user knows it by), else against the process's, as the file system resolves it: a `..` leaves the directory a link before it leads to (the part up to the last `..` through `realpath(3)`), never folded away as text, which could name another file; it must be a file or folder there, at most 16 at once. The command finds the node through the variables herdr-core gives its programs: `open.sock` beside the core's socket (`HC_TERMINAL_SOCKET`), naming its terminal (`HC_TERMINAL_ID`). Outside a terminal of the product it fails (`veldr PATH` is the usage error it always was), and `veldr` alone there prints its usage instead of starting a hub. A path named like a command is given as `./serve` or `veldr open serve`.

**The node** (`backend/machine/open.ts`) serves `<run>/open.sock` (0600 in the 0700 run directory, peers of the user's uid only, at most 8 connections, one request of at most 96 KiB within 5 s each, 8 requests at once and one more per second). It checks the request's form (`validOpenRequest`, `backend/shared/proto/agentproto/open.ts`) and relays it to its hubs over a stream of op `term.open`: with one hub, action `open`; with several, `probe` to each first (how long ago one of its clients typed into the terminal), then `open` to the hub of the freshest typist, the next one when that one has no window any more.

**The hub** (`backend/features/terminals/open.ts`, `switchboard.ts`) answers from its clients of `/api/v1/term`: the terminal's typist is the client whose stream typed into it last (input frames only, through a stream that may still type). Its window shows the files when it asked for them (`opens`, sent by the main window of the web UI, not by detached tabs or the mobile PWA) and its user may read the machine's files (`caller.machineLevel(m, 'files')`); else a window of the same user (the same kind of client and user) that does, one showing the terminal first, else one following the machine. No window of another user ever stands in. The chosen client gets `open {m, terminal, files}` and the hub audits `term.open`. A machine opens at most 16 at once and one more per second.

**The window** (`web/src/actions.ts` `openFromTerminal`, `web/src/state/terms.ts`) opens each file in an editor to keep in the terminal's workspace, at its line and column, as the file explorer opens one, and reveals each folder in the explorer; without the File Explorer plugin, as a path in a terminal opens ([06](06-quick-look-and-files.md)). The editor reads the file through the hub with the window's own access.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| A variable in the terminal's environment naming the socket (`VSCODE_IPC_HOOK_CLI`) | The core's own variables (`HC_TERMINAL_SOCKET`, `HC_TERMINAL_ID`, which both cores set, [21](21-terminal-core.md)) name the socket's directory and the terminal already, in every terminal of the core, kept ones and those of earlier releases included; a variable in `terminal.run`'s `env` would be persisted by herdr-core and missing from older terminals. |
| `PATH` in the terminal core's environment | The core runs as a service of its own for days and is started again only on an upgrade; its environment would reach new terminals late, and the user's own programs of the core too. |
| `PATH` in `terminal.run`'s `env` | The hub does not know the `PATH` the program inherits; it would replace it. |
| Editing `~/.profile` or `~/.zshrc` | The user's files are the user's; the directory is documented for them to add. |
| Sending `open` to every window that shows the terminal | Several users see a machine's terminals; a command one typed would open files in the others' windows. |
| A token in the terminal's environment proving the terminal | Any process of the user reads other processes' environments and can type into any terminal of the core anyway; the terminal is a hint where to show files, which grants nothing. |
| `open` on `/ws` | The terminal channel knows which client typed into which terminal; `/ws` does not. |

## Failure modes

- **Not a terminal of the product** (no `HC_TERMINAL_*`, or no `open.sock` beside the core's socket: another program's terminal, an earlier release's node) → the command says so, exit 1.
- **No hub connected** → `no_hub`; **no window typed into the terminal**, or none of that user may show files → `no_window`; **too many requests** → `busy`; **a hub of an earlier release** → `unsupported`; each a message and exit 1.
- **A path that is not there**, a device or socket → refused before asking, exit 1.
- **The link's executable removed** (its build collected, [10](10-remote-resource-lifecycle.md)) → the next node links its own when it starts; until then the command fails as a missing program.
- **A startup file that sets `PATH`** → `veldr` is not found in that terminal; `<data>/bin/veldr` still works.

## Security

The command and its socket admit nothing beyond what the machine's user already has: `open.sock` takes the user's own processes only, which may already type into every terminal of the core. A request names its terminal from the caller's environment: a hint where to show files, never a grant. The hub trusts the node's request no further than its form and rate; it shows files only in a window of the user who typed into the terminal, only of a machine that user may read files of, and the window reads them with its own access. Nothing is written to the user's shell startup files. See [SECURITY.md](../../SECURITY.md).

## Testing

- `backend/hosts/machine/open.test.ts`: paths (a `..` after a link as the file system has it), `-g`, the shell's directory, the request on a node's socket, the messages and statuses outside a terminal of the product, and the command line telling paths from commands.
- `backend/machine/open.test.ts`: `open.sock` (one hub, several hubs by their typists, another user's peer, no hub, an earlier release's hub, the rate) and the command's link.
- `backend/features/terminals/open.test.ts`: the typist's window, its user's other windows standing in and never another user's, the requests' form and rate, and `PATH` in the terminals the hub starts (with vault presets too).
- `backend/shared/proto/hc/hc.test.ts`, `backend/shared/proto/agentproto/open.test.ts`; `web/src/__tests__/term.test.ts`, `editorPlacement.test.ts`.
