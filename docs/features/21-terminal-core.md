# 21 · Terminal core

A machine's terminals live in a terminal core, a server that keeps terminals and their programs alive across node restarts, hands viewers a terminal's raw output and stores small JSON documents (the clients' layout). It knows nothing of workspaces, tabs or panes.

## Context

Two cores speak the same hc protocol on the same socket, `<run>/hc.sock`, so the hub and the clients do not tell them apart:

- **The node's own** (`backend/machine/termcore`, `native/pty-holder`), the default: one small detached C process per terminal, the `pty-holder`, owns the terminal's PTY, its program's process group and a bounded ring of its output; the node serves the protocol in its own process over them and keeps records and documents in SQLite.
- **herdr-core** (github.com/herdrdev/herdr-core), an external server kept as a fallback until a future release removes it ([below](#removing-herdr-core)).

What clients rely on, and both cores therefore do: an attach sends a first paint (clearing the screen, not the scrollback) with no end marker, then output against credit the viewer returns; a terminal takes the size of the non-observing viewer active last, and a viewer attached at 0 × 0 sets none ([22](22-terminal-protocol.md)); a subscriber that fell behind gets a new complete snapshot; terminals started with `keep: true` come back as a new shell at the same address when their program ended with the core or a signal ended it (a shutdown, a logout), not when it exited with a code (the node's own core learns of an exit while no node was there from what the pty-holder left, `native/pty-holder/README.md`) ([33](33-workspace-restore.md)); every program of a terminal gets `HC_TERMINAL_SOCKET` and `HC_TERMINAL_ID`, by which `term-env`, the product's command ([49](49-terminal-command.md)) and the chat host find the node. They differ in one way that matters: with history `lines`, herdr-core's `terminal.read` scrolls a program on the alternate screen for every viewer, while the node's own core reads its scrollback without touching the program.

## Decisions

### A pty-holder per terminal

Each terminal is held by its own detached `pty-holder`, so terminals outlive the node: its exit, its replacement by a newer build, its crash. Whenever a node starts it adopts the live pty-holders and replays their rings. Rejected: terminals as the node's children (they would end with the node, which every release replaces); a rendering multiplexer such as tmux (must be installed everywhere, renders for one client); herdr-core alone (an external executable per platform, its session state outside the product's, and its own update and takeover rules, where the node's own core needs only a small C program).

### Whichever core answers is adopted

Whatever the hub asks for, a core that answers on `hc.sock` is adopted: starting the other over it would leave its terminals unreachable. Without one, live pty-holders of the instance make it the node's own. Otherwise the machine's `machines.terminalCore` setting chooses, `auto` meaning the node's own wherever the build carries a pty-holder. Nothing records which core runs, since a record could disagree with the sockets and pty-holders that are the truth. Switching kind means stopping the core, which ends its terminals. Before herdr-core stops for good, its layout document carries over into the node's own core, whose next addresses follow herdr-core's, so the layouts clients keep never name a terminal the node's core starts later.

### One server per instance, handed over in place

A lock (`<run>/termcore.lock`) keeps one server of the node's own core per instance and host: a node handing over to a newer build lets go of its core before it gives up its socket, and the newer node waits for the lock and adopts the terminals.

### Delivered with the build, verified, never downloaded

Each executable carries its platform's pty-holder and herdr-core ([42](42-typescript-backend.md#the-machine-side)); machines often have no internet ([09](09-air-gapped-installs.md)). The node installs a carried executable only at the digest the hub's release recorded and checks it before every start. The pty-holder lives at a fixed path per host, renamed into place so running holders keep the file they started from, because on macOS each pty-holder disclaims the node as its responsible process and the terminals' Full Disk Access is what that file was granted ([16](16-desktop-packaging.md#full-disk-access-macos)).

### Started only for a client that uses terminals

A core starts only for a client that uses the machine's terminals (a `/api/v1/term` subscription that is not passive) or from the UI's "start terminal service". The hub's own observers and passive subscriptions connect only to a core that runs ([22](22-terminal-protocol.md)), so a machine nobody uses terminals on runs none. Only the UI's "stop terminal service" or `veldr node stop --terminal-core` stops a core.

### Backpressure from the slowest hop

A stream's credit is returned only once the caller has passed the bytes on, so a slow browser slows the program rather than filling memory along the way; acknowledging as soon as read was rejected for that reason.

### The core stays the instance's

The core never shares anything with a herdr-core the user runs; herdr-core's default session was rejected because it would share terminals and restarts with the user's own. herdr-core gives its terminals' programs `HC_SESSION` and `HC_SOCKET`, by which a herdr-core client run inside (herdr's app, `hc`) would take this core for its own, start terminals in it outside every layout, or take the session over with another executable. So the hub starts each terminal's program through `/usr/bin/env -u HC_SESSION -u HC_SOCKET` (`isolatedRun` of `backend/shared/proto/hc/isolate.ts`). A herdr-core of another release that took the session over anyway is left running; the node does not move it back on its own.

The core also starts without the variables of the terminal, multiplexer or coding agent the node itself was started in (`cleanEnv` of `backend/machine/env.ts`), so shells do not take themselves for nested sessions and Claude Code saves its transcripts ([35](35-agent-native-view.md)).

### Every pty-holder has an owner and ends without one

A pty-holder's owner is its terminal's record in the instance's core. One that no node can reach again (its socket gone from its path, its launcher gone before it reported ready, no record naming it) ends its program and exits rather than run on, and stopping the core ends every pty-holder under the run directory, also those of another protocol version. One that only dropped a stalled node stays the terminal's, and the node attaches again. Bounds and retention: [deployment](../deployment.md#remote-resources).

### Removing herdr-core

A future release removes herdr-core as a core the node starts or installs: `backend/scripts/fetch-hc.ts` and `hcdist.ts`, `build.ts --hc` and the executables' `herdr-core.gz` and `machine/hc.json`, `backend/machine/herdrcore.ts` and the agent's `carryHC`, the hub's herdr-core install and upload (`lifecycle.ts`'s `HCSource`, `install`, `sendExecutable`, `embeddedHC`), history's reading of herdr-core's `restore_screen` and the `config.toml` shell, the herdr-core branch of the Full Disk Access status and the desktop's, the setting's `herdr-core` value, and the integration runs against a real herdr-core. It keeps adopting a herdr-core that still answers on `hc.sock` (stopped with its own `server stop` while its executable is there), answers older hubs' `ensure` and `install` harmlessly, and keeps housekeeping's `hc/` exception. Build nothing new on herdr-core.

## Invariants

- The hc protocol's generation 1 only grows; herdr-core's release is pinned in `backend/scripts/hcdist.ts`.
- The pty-holder's wire protocol (`native/pty-holder/protocol.h`, its HELLO `v`), exit record format (`<addr>.exit`, pre-reserved at start in `<addr>.exitres` so exit commits survive `ENOSPC` without changing the final file format), and the core's database migrations (`backend/machine/termcore/store.ts`) are contracts across releases: a newer node adopts the terminals an older one left ([AGENTS.md](../../AGENTS.md) rule 7).
- During runtime, metadata updates in `termcore/server.ts` (OSC title, cwd, resize, finish status) degrade gracefully on `SQLITE_FULL` instead of crashing the node, while pre-spawn terminal registration fails closed with `no_space` without spawning an unrecorded holder.
- `HCStatus`'s `digest` and `embedded` are set only while herdr-core runs or would start, so a hub of an earlier release, which checks them, accepts the node's own core; the hub's herdr-core digest checks apply only to herdr-core and to nodes that report no kind.
- The hc client registers a channel a reply opens before it reads the next frame, since the channel's frames follow at once (`backend/shared/proto/hc`).
- The chat host and other hidden terminals are hidden by their reserved name and label together (`hidden` of `backend/shared/proto/agentproto`); a label alone hides nothing, since any program can set one.
- Never call `terminal.read` with `lines` above 0 for a view-only client or from a background task.

## Security

Whoever reaches the core's socket or a pty-holder's gets the user's shell: the sockets are 0600 in private directories and check the peer's user id, and pty-holders accept only a fixed set of signals. The pty-holder and herdr-core are verified by their digests before they run. See [SECURITY.md](../../SECURITY.md).
