# 49 · The command in terminals

`veldr open PATH` (or `veldr PATH`) in a terminal the product started shows files in the editor, and opens folders as workspaces, in the window whose user typed into that terminal, as `code` does in VS Code's integrated terminal.

## Context

The terminals run in a terminal core of the instance ([21](21-terminal-core.md)), the node is a stateless worker several hubs share ([39](39-nodes.md)), and multiple windows can display the same terminal. Nothing tells the node which window a terminal is shown in, and the product's executable is on no machine's `PATH` by itself.

## Decisions

- **A stable script that follows the newest node.** The node publishes `<data>/bin/veldr` and the [MCP launcher](30-variable-vault.md#the-mcp-server) before accepting clients. Either command may be the first request for an extension. The scripts select a platform-specific link beside them so their paths survive upgrades and [shared homes](40-shared-homes.md) can serve different operating systems and architectures.
- **`PATH` set per program by the hub.** The hub starts each terminal's program through `/bin/sh -c PATH_SCRIPT sh <cli_dir> <program…>`, which puts the directory first unless it is there and `exec`s the program (`backend/shared/proto/hc/isolate.ts`), as VS Code's server prepends its remote CLI. Rejected: `PATH` in the terminal core's environment (the core runs for days, so new terminals and the user's own programs of the core would get it late); `PATH` in `terminal.run`'s `env` (the hub does not know the `PATH` the program inherits and would replace it); editing `~/.profile` or `~/.zshrc` (the user's files are the user's). A shell whose startup files set `PATH` outright drops it; the user can add `<data>/bin` themselves.
- **The core's own variables find the node.** The command reaches `open.sock` beside the core's socket (`HC_TERMINAL_SOCKET`) and names its terminal by `HC_TERMINAL_ID`, which both cores set in every terminal, kept ones and those of earlier releases included. A variable of our own (as `VSCODE_IPC_HOOK_CLI`) would be persisted by herdr-core in `terminal.run`'s `env` and missing from older terminals.
- **The typist's window shows the files.** Route the request to the last client that typed in the terminal. If it does not accept opens, prefer another window of the same owner showing that terminal. Several hubs may share a node, so the node compares the most recent input across them. Broadcasting would open files in unrelated windows.
- **A folder is a workspace.** Naming a folder says where the user wants to work, which a workspace is and a row in the explorer is not. The machine's workspace of that folder is shown if it has one, so repeating the command makes no duplicates.
- **Non-goals:** writing the user's shell startup files; `PATH` in terminals the product did not start (an ssh login, another program's terminal); waiting for the file to close (`code --wait`); creating missing files; opening another machine's files.

## Invariants

- No window of another user ever stands in for the typist's (`Switchboard.opener`).
- A terminal address only suggests where to open the file. The receiving window reads it over its own hub connection.

## Security

`open.sock` admits the user's own processes only, which may already type into every terminal of the core, so the command adds no capability on the machine; the hub trusts a node's request no further than its form and rate. Guardrails and bounds: [SECURITY.md](../../SECURITY.md), [deployment](../deployment.md#remote-resources).
