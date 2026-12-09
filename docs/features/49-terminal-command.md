# 49 · The command in terminals

`veldr open PATH` (or `veldr PATH`) in a terminal the product started shows files in the editor, and folders in the file explorer, of the window whose user typed into that terminal, as `code FILE` does in VS Code's integrated terminal.

## Context

The terminals run in a terminal core of the instance ([21](21-terminal-core.md)), the node is a stateless worker several hubs share ([39](39-nodes.md)), and several users of one hub may look at the same terminal ([08](08-web-access-and-security.md#users-and-authorization)). Nothing tells the node which window a terminal is shown in, and the product's executable is on no machine's `PATH` by itself.

## Decisions

- **A stable script that follows the newest node.** Each node of a compiled build makes `<data>/bin/veldr` a POSIX script that runs `veldr-$(uname -s)-$(uname -m)` beside it, a link to the node's own executable (`backend/machine/open.ts`): the path in `PATH` outlives upgrades, and a home several platforms share has a link per platform ([40](40-shared-homes.md)). The node names the directory in its hello (`Info.cli_dir`).
- **`PATH` set per program by the hub.** The hub starts each terminal's program through `/bin/sh -c PATH_SCRIPT sh <cli_dir> <program…>`, which puts the directory first unless it is there and `exec`s the program (`backend/shared/proto/hc/isolate.ts`), as VS Code's server prepends its remote CLI. Rejected: `PATH` in the terminal core's environment (the core runs for days, so new terminals and the user's own programs of the core would get it late); `PATH` in `terminal.run`'s `env` (the hub does not know the `PATH` the program inherits and would replace it); editing `~/.profile` or `~/.zshrc` (the user's files are the user's). A shell whose startup files set `PATH` outright drops it; the user can add `<data>/bin` themselves.
- **The core's own variables find the node.** The command reaches `open.sock` beside the core's socket (`HC_TERMINAL_SOCKET`) and names its terminal by `HC_TERMINAL_ID`, which both cores set in every terminal, kept ones and those of earlier releases included. A variable of our own (as `VSCODE_IPC_HOOK_CLI`) would be persisted by herdr-core in `terminal.run`'s `env` and missing from older terminals.
- **The typist's window shows the files.** The hub answers from its clients of `/api/v1/term`, which know who typed into which terminal (`/ws` does not): the window of the client whose stream typed into the terminal last, if it asked for opens and its user may read the machine's files; else another window of the same user, one showing the terminal first (`Switchboard.opener`). Sending `open` to every window that shows the terminal was rejected: a command one user typed would open files in other users' windows. With several hubs, the node probes each for how recently one of its clients typed and opens through the freshest (`relayOpen`).
- **Non-goals:** writing the user's shell startup files; `PATH` in terminals the product did not start (an ssh login, another program's terminal); waiting for the file to close (`code --wait`); creating missing files; opening another machine's files.

## Invariants

- No window of another user ever stands in for the typist's (`Switchboard.opener`).
- The terminal a request names is a hint where to show files, never a grant: the window reads them through the hub with its own access.

## Security

`open.sock` admits the user's own processes only, which may already type into every terminal of the core, so the command adds no capability on the machine; the hub trusts a node's request no further than its form and rate. Guardrails and bounds: [SECURITY.md](../../SECURITY.md), [deployment](../deployment.md#remote-resources).
