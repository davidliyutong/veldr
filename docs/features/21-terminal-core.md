# 21 · Terminal core

## Context

A machine's terminals live in a terminal core: a server that keeps terminals and their programs alive, hands viewers a terminal's raw output and stores small JSON documents (the clients' layout); it knows nothing of workspaces, tabs or panes. Two cores speak the same protocol on the same socket, `<run>/hc.sock`, so the hub and the clients do not tell them apart:

- **The node's own** (`backend/machine/termcore`, `native/pty-holder`), the default. One small detached C process per terminal, the pty-holder, owns the terminal's PTY, its program's process group and a bounded ring of its output, behind a private socket (`<run>/pty/<address>.sock`). The node serves the protocol in its own process (`InternalCoreServer`) over them, keeps the terminals' records and documents in SQLite (`<data>/termcore-<host id>.db`) and adopts the live pty-holders again whenever it starts, so terminals outlive the node: its exit, its replacement by a newer build, its crash.
- **herdr-core** (`hc`, github.com/herdrdev/herdr-core), the external server earlier releases ran, kept as a fallback until a future release removes it (below).

What the design relies on in the protocol (generation 1, which only grows; herdr-core's release pinned in `backend/scripts/hcdist.ts`):

- JSON-RPC 2.0 on a unix socket, switched to frames by `hello`. The node's own core says `internal` among the hello's features and in its version (`internal-<build>`); herdr-core reports its own version.
- `terminal.attach` sends a first paint (clearing the screen, not the scrollback; no end marker), then the program's output, against 256 KiB of credit per channel that the viewer returns as it passes bytes on; a viewer 4 MiB behind gets a new paint. Viewers encode their own input; an observing attach is invisible.
- `terminal.read` with `lines` on a program on the alternate screen scrolls the program in herdr-core, which every viewer sees; the node's own core reads its scrollback without touching the program.
- A terminal takes the size of the non-observing viewer active last; a viewer attached with a size of 0 × 0 sets none, typing or alone ([22](22-terminal-protocol.md)).
- `events.subscribe` gives a snapshot, then events; `missed` carries a new complete snapshot for a subscriber that fell behind.
- Terminals started with `keep: true` come back as a new shell at the same address when the core runs again ([33](33-workspace-restore.md)); documents persist.
- Every program of a terminal gets `HC_TERMINAL_SOCKET` (the core's socket, whose directory holds the node's sockets) and `HC_TERMINAL_ID` (the terminal's address): `term-env`, the product's command ([49](49-terminal-command.md)) and the chat host find the node by them.

## Goals / non-goals

Goals: a terminal core per machine owned by the instance, sharing nothing with a herdr-core the user runs; terminals that outlive the node; its programs delivered with the machine build and verified; backpressure from the slowest hop to the program; the UI saying which core a machine runs.

Non-goals: emulating terminals ([26](26-web-terminals.md)); the client protocol ([22](22-terminal-protocol.md)); the core on Windows.

## Design

**Client** (`backend/shared/proto/hc`). A reply that opens a channel registers it before the next frame is read, since the channel's frames follow at once. A stream's `ack` returns credit only when the caller has passed bytes on, so a slow browser slows the core instead of filling memory along the way.

**Which core runs** (`backend/machine/core.ts`). Whichever core answers on `hc.sock` is adopted, whatever is asked for: starting the other over it would leave its terminals unreachable. Without one, live pty-holders of the instance make it the node's own (it adopts them). Otherwise the machine's setting `machines.terminalCore` (`auto`, `internal`, `herdr-core`; [13](13-settings-and-appearance.md)), which the hub sends with op `hc` (`Header.core`), chooses; `auto` is the node's own wherever the build carries a pty-holder, else herdr-core, which the hub can upload. Nothing records which core runs: the socket and the pty-holders tell. A restart keeps the kind; switching means stopping the core (which ends its terminals) and starting it again. Before herdr-core stops for good, its layout document is copied into the node's own core's state and the next addresses there follow herdr-core's, so the clients' layouts carry over.

**The two cores behind one facade.** `TerminalCore` (`core.ts`) chooses, reports and stops; `InternalCore` (`termcore/backend.ts`) and `HerdrCore` (`herdrcore.ts`) start and stop their kind; op `hc` (`coreop.ts`) runs on them without branching on the kind elsewhere. `HCStatus` (`backend/shared/proto/agentproto`) carries `kind` and the executables of both (`pty_holder`, `herdr_core`); its older `digest` and `embedded` are set only while herdr-core runs or would start, so a hub of an earlier release, which checks them, accepts the node's own core. The hub records the kind from each core's hello (`HCState.kind`, also for nodes of earlier releases) and shows it in the machine's settings, the sidebar's tooltip and the dependency doctor; the hub's digest checks of herdr-core (`backend/features/terminals/lifecycle.ts`) apply only to herdr-core and to nodes that report no kind.

**The node's own core** (`backend/machine/termcore`). `<run>/termcore.lock` (flock) keeps one server per instance and host: a node handing over to a newer build lets go of its core before it gives up its socket, and the newer node waits for the lock and adopts the terminals. The pty-holder spawns the terminal's program in a session of its own and keeps draining its output into the ring while no node is attached; a node that attaches replays the ring and takes over, a client that stalls is dropped rather than blocking the program ([native/pty-holder/README.md](../../native/pty-holder/README.md)). `machine.exec` (the privacy probe, [16](16-desktop-packaging.md)) runs its command in a pty-holder of its own under `<run>/pty-exec/`, as the terminals' programs run.

**Delivery.** Each executable carries its platform's pty-holder (`pty-holder.gz`, from `native/build.sh`, checked against `dist/native/SHA256SUMS` by `backend/scripts/build.ts`; musl builds carry the static musl one). Before each start of its core the node brings `<hostDir>/pty-holder` to that digest, renaming a fresh copy over the file (`backend/machine/exefile.ts`): pty-holders that run keep the file they started from. The path is fixed per host: on macOS each pty-holder disclaims the node as its responsible process (`posix_spawn` with `responsibility_spawnattrs_setdisclaim`), so the terminals' Full Disk Access is what that file was granted. Runs from the sources and tests name a pty-holder with `<ENV_PREFIX>PTY_HOLDER_BIN`. herdr-core is delivered as before: each executable embeds its platform's and records the digests of all ([42](42-typescript-backend.md#the-machine-side)); the node installs its copy only when its digest is the one the hub's release recorded, restarts a running herdr-core after an install (its successor adopts the programs), and hashes the file again before every start.

**Starting.** A core starts only for a client that uses the machine's terminals (the first `/api/v1/term` subscription that is not passive) or from the UI's "start terminal service" ([22](22-terminal-protocol.md)): the hub's own observers and passive subscriptions (a phone reading the layouts of its home list) connect only to a core that runs, so a machine nobody uses terminals on runs none.

**Stopping.** Only the UI's "stop terminal service" ([02](02-multi-machine-transport.md)) or `veldr node stop --terminal-core` stops a core: herdr-core with its own `server stop`, the node's own by ending every pty-holder (it is started first when only pty-holders are left).

**Hidden terminals** (`backend/machine/hidden.ts`). The chat host ([37](37-agent-chats.md)) runs as a terminal of the instance's core, either kind, so it outlives the node. Its reserved name and the label `veldr.hidden` together (`hidden` of `backend/shared/proto/agentproto`) hide it from clients, agent detection and history; a label alone hides nothing.

**Environment** (`backend/machine/env.ts`). The core starts without `HC_*`, `HERDR_*`, multiplexers' variables and coding agents' session markers (`cleanEnv`), so shells do not take themselves for nested sessions and Claude Code saves its transcripts ([35](35-agent-native-view.md)). Terminals of ssh machines get `SSH_CONNECTION` and `SSH_CLIENT` (`terminal.sshEnv`): programs then know the clipboard and browser are elsewhere.

**The core stays the instance's** (`backend/shared/proto/hc/isolate.ts`). herdr-core gives every program of its terminals `HC_SESSION` (and `HC_SOCKET`, inherited from the node that started it), by which a herdr-core client run there (an app with a core of its own, such as herdr's, or `hc`) would take this core for its own: its terminals would be started in it, outside every layout, and a newer herdr-core would take the session over with its own executable (`server restart`, `update`). The hub therefore starts each terminal's program through `/usr/bin/env -u HC_SESSION -u HC_SOCKET` (`isolatedRun`): the argv given, a line as the core runs one (`sh -c`), or the shell the core would choose, which the node names in its hello (`Info.shell`: herdr-core's `config.toml` shell, read while herdr-core is kept, else `$SHELL`, a login shell on macOS); the `term-env` trampoline drops them for terminals with vault presets. `HC_SCOPE` and the terminal's variables (`TERMINAL_VARS`) stay. A replacement shell herdr-core starts for a kept terminal after a restart gets `HC_SESSION` again, and so does a terminal of a node of an earlier release, which names no shell. When the node names the directory of the product's command (`Info.cli_dir`), the program is started through `/bin/sh` after that, which puts the directory first in its `PATH` and `exec`s it (`withPath`, [49](49-terminal-command.md)); clients see the program's argv without that shell.

**Who owns a pty-holder, and how it ends** ([deployment](../deployment.md#remote-resources)). Its owner is the terminal's record in the instance's core; it ends with its program, on `terminal.kill` or `rm`, or when the core is stopped. So that none runs on without one:

- A pty-holder nobody is attached to looks every 30 s (and as soon as its client is gone) whether its socket is still the one it bound; once it is not (the run directory removed), it ends its program as `STOP` does and exits. An attached one stays: its node still owns it.
- A pty-holder whose launcher is gone before it reported ready ends at once, and a start that fails after the launcher ran (a timeout, an abort) stops whatever answers on the socket it asked for.
- A terminal's record is written before the holder is started (deleted if spawning fails), any unrecorded holder found at start is stopped, and a holder that comes up while the core stops is stopped.
- A pty-holder closes a client that makes no progress for 5 s; one that is only behind by its queue (512 KiB) is fed from the ring from there on, skipping what the ring no longer holds. The node attaches again to a holder that closed the connection and continues after the last byte it has (three fast tries, then every 10 s while a process still listens on the socket); the terminal is `holder_lost` only when nothing listens on its socket.
- Stopping the core sends `STOP` to every socket under `<run>/pty/` and `<run>/pty-exec/` without reading its `HELLO`, so pty-holders no record names, and those of another protocol version (not adopted, left running and logged at a start), end too.

**Retention** ([deployment](../deployment.md#remote-resources)). Finished terminals' records go a day after they finished (at the core's start and every hour; a kept one that comes back as a new shell stays), a `machine.exec`'s pty-holder left over 10 minutes is ended when the core starts; another host's `termcore-<host id>.db` as long as its directory (180 days unused), since its pty-holders may run on without a node; another host's directory keeps its `pty-holder` and `hc/` as long as the directory (180 days unused); installs that did not finish go after an hour.

### Removing herdr-core

A future release removes herdr-core as a core the node starts or installs: `backend/scripts/fetch-hc.ts` and `hcdist.ts`, `build.ts --hc` and the executables' `herdr-core.gz` and `machine/hc.json`, `backend/machine/herdrcore.ts` and the agent's `carryHC`, the hub's herdr-core install and upload (`lifecycle.ts`'s `HCSource`, `install`, `sendExecutable`, `embeddedHC`), history's reading of herdr-core's `restore_screen` and the `config.toml` shell, the herdr-core branch of the Full Disk Access status and the desktop's, the setting's `herdr-core` value, and the integration runs against a real herdr-core. It keeps adopting a herdr-core that still answers on `hc.sock` (stopped with its own `server stop` while its executable is there), answers older hubs' `ensure` and `install` harmlessly, and keeps housekeeping's `hc/` exception.

## Alternatives considered

| Option | Why not |
| --- | --- |
| A multiplexer that renders panes (tmux) | Must be installed everywhere; renders for one client. |
| herdr-core alone | An external executable per platform, its session state outside the product's, and its own update and takeover rules; the node's own core needs only a small C program. |
| Terminals as the node's children | They would end with the node, which is replaced with each release. |
| The pty-holders' socket discovery stored in a file | The sockets themselves are the record; a file can disagree with them. |
| herdr-core's default session | Would share terminals and restarts with the user's own herdr-core. |
| Downloading herdr-core on the machine | Machines often have no internet ([09](09-air-gapped-installs.md)). |
| Acknowledging output as soon as read | A slow browser's backlog would grow inside the core. |

## Failure modes

- **Archive missing or digest mismatch** → the build fails.
- **No pty-holder and no herdr-core in the machine build, none installed** → `not_bundled`; another herdr-core than the release recorded → `install_failed`; an executable changed after install → `bad_digest`.
- **Core does not start** → `start_failed` with its output; another node of the instance still holding the node's own core → `start_failed` after 15 s.
- **The node ends or is replaced** → the terminals keep running in their pty-holders; the next node adopts them and replays their output.
- **A pty-holder closes the node's connection but runs on** (the node's loop stood still, the machine slept) → the node attaches again and replays from the last byte it has; nothing changes for the clients beyond output the ring no longer held.
- **The run directory is removed under running pty-holders** → each ends its program and exits within 30 s of its node letting go; their terminals are `holder_lost`.
- **A pty-holder ends without the node** (killed, the machine rebooted) → its terminal is `holder_lost`; when the core starts again (after a reboot, or stopped and started), a kept terminal comes back as a new shell at its address, in its directory, with its name and labels, as with herdr-core ([33](33-workspace-restore.md)).
- **The program of a kept terminal is killed** → herdr-core starts a new shell at the address; the node's own core finishes the terminal, as when the program exits, and its pane closes.
- **Connection lost** → clients resubscribe and take the new snapshot.
- **A herdr-core of another release took the session over** (a herdr app run in a terminal started before the core's variables were dropped, or in a kept terminal's replacement shell) → the core runs on with that executable, its programs kept; the node does not move it back on its own. Its terminals of that app are in none of the layouts, and the UI asks nothing of them ([07](07-agent-native-workflow.md)).

## Security

Whoever reaches the core's socket or a pty-holder's gets the user's shell: the sockets are 0600 in private directories and check the peer's user id; pty-holders accept only a fixed set of signals. The pty-holder and herdr-core are verified by their digests before they run. See [SECURITY.md](../../SECURITY.md).

## Testing

- `backend/machine/termcore/leaks.test.ts`: every way a pty-holder could be left without an owner (its socket gone, its launcher killed, a failed start, another protocol version, no record, the core stopping during a start, an old `machine.exec`), the node attaching again to a holder that dropped it (extended: a flooding program, a node standing still for longer than the holder waits), and the finished records' retention.
- `backend/machine/termcore/holder.test.ts`, `termcore.test.ts` (build a pty-holder for the host with `native/build.sh host`): the pty-holder's protocol, adoption after the node lets go, the terminals' variables, `machine.exec`, the choice of core and the one-server lock.
- `backend/scripts/fetch-hc.test.ts`, `backend/scripts/native.test.ts`, `backend/kernel/payloads.test.ts`: archives, the native matrix and recorded digests; `backend/shared/proto/hc/hc.test.ts`: the client against a scripted core.
- `backend/machine/agent.test.ts`, `hidden.test.ts`, `housekeeping.test.ts`: install and digest checks, hidden helpers, retention, the privacy status.
- `backend/features/terminals/terminals.test.ts`: the hub's state with the kind of core; `web/src/__tests__/machineCore.test.tsx`, `fullDiskAccess.test.ts`: what the UI shows.
- `make it`: `backend/features/terminals/integration.test.ts` against the node's own core (`IT_CORE=internal`, the build carrying `dist/native`'s pty-holder) and against a real herdr-core; `backend/machine/integration.test.ts` against herdr-core.
