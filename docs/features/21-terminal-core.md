# 21 · Terminal core

## Context

A machine's terminals must survive SSH loss, hub restarts and [node replacement](39-nodes.md). The built-in core and herdr-core share the hc protocol and the instance's private socket. Clients depend on the same [terminal behavior](22-terminal-protocol.md) across both implementations.

## Decisions

### Standalone termcore and a veldr-holder per terminal

The built-in terminal core runs as a standalone Zig daemon (`termcore`, in `native/termcore/`) serving `hc` Generation 1 on `<run>/hc.sock` with pure-Zig Ghostty VT and SQLite WAL persistence, over one detached [veldr-holder](../../native/veldr-holder/README.md) per terminal. Running `termcore` outside the node isolates terminal I/O and VT parsing from Bun's event loop, removes WebAssembly from the machine side, and lets terminals and live viewer connections survive same-version node restarts without disconnecting.

The [same binary](../../native/veldr-holder/README.md) also supervises chat agents in Pipe mode. Only PTY instances have a terminal address or take part in core adoption.

Each detached `veldr-holder` owns the PTY, its process group and the authoritative Ghostty terminal state. Programs can enter an alternate screen or enable mouse tracking once, long before they go quiet. A byte suffix cannot establish those modes, the cursor, or the state of a split control sequence. The holder consumes every write and answers queries exactly once, including while `termcore` is absent.

Identify the built-in terminal's VT engine with `TERM_PROGRAM=ghostty` so programs such as Codex can opt into live color changes. Keep `TERM=xterm-256color` for machines without Ghostty terminfo. Only the holder sends color scheme reports, since multiple viewers can observe the same change and an unsolicited report can become shell input.

Record ownership before spawning. If the database is full, refuse the launch. A live terminal can tolerate failed title or size updates. An unrecorded holder could be mistaken for an orphan on the next adoption. Give every terminal's program the core's socket and its own terminal id in its environment (`TERMINAL_VARS`): the shell integration and the product's command find their terminal through them, and nothing fails visibly at spawn when they are missing.

### Whichever core answers is adopted

Always adopt the core answering on `hc.sock`. A connection with an inconclusive handshake still indicates a possible owner; a connect `ENOENT` re-checks `hc.sock` so a removed socket is treated as absent while a replaced one still blocks takeover. Never publish a replacement over an occupied socket. Serialize takeover and delegated legacy mutating operations through the instance's core lock (`termcore.lock`, handed off atomically to `termcore` via `--lock-fd`).

Three generations interoperate without losing user terminals:
- A live `herdr-core` on `hc.sock` is always adopted and never displaced.
- A Generation-2 in-node TS server can release `node.lock` before it finishes detaching `hc.sock` on takeover. An in-flight installation retains the lock through publication even when the requesting node retires. The successor waits for `termcore.lock` and checks again for holders before accepting clients. With holders left, standalone `termcore` adopts their `protocol.h` v1 sockets and `termcore-<hostid>.db` v1. A concurrent stop that removed the last holder stays in effect.
- A standalone `termcore` matching the node’s version and executable digests is reused without disconnecting viewers. The retiring node releases its owner connection. The successor checks the live socket, daemon metadata and process identity again before detaching a different build. It waits for the core lock and reconnects surviving holders. An inconclusive identity blocks replacement.

A retiring node never starts another core. A hub can still request one from the old node before it learns of the handover.

`termcore` runs for the nodes that own it, each by a connection it holds open, and detaches when it has had none for 10 s; the programs run on in their holders. A client's connection does not count. A node of an earlier release, after a rollback or for a hub that was not updated, waits 15 s for `termcore.lock`, then refuses a socket that still answers, and cannot stop what it does not serve: a daemon that outlived its nodes, killed ones included, would shut it out for good. A lock of its own for `termcore` would not help, since the socket is refused too.

When no core is running, use the built-in implementation if holders survive or the [build](42-typescript-backend.md#the-machine-side) includes `veldr-holder` and `termcore`. An older hub's preference cannot restart herdr-core after migration. Only a development build lacking the bundled helpers can select the fallback.

### Starting and stopping

Passive observers leave a stopped core alone. A client using terminals can start it on demand. Apply a stop or start decision only when its queued command begins on the original connection. A lost reply can follow a successful command.

Keep terminal programs separate from the launching user's own multiplexers and coding agents. Strip inherited session variables, including herdr-core's, so a nested command cannot accidentally take over the product's session. Preserve the terminal's own socket and ID so [local commands](49-terminal-command.md) can reach the node.

### Backpressure from the slowest hop

The Rust node and hub bind each native terminal stream to its authenticated session. The workspace grants the attachment. When it ends, the client opens a new viewer over the retained transport and resumes from a checkpoint. The PTY and holder continue independently of that viewer’s credit.


The holder drains the PTY independently of viewer credit. A successor `termcore` requests a contiguous suffix or receives a Ghostty checkpoint at a known position. A resize has its own position because output on either side belongs to different grids. `termcore`'s read-only replica serves reads and viewer checkpoints at the exact position it has forwarded. It never sends a second reply to a program.

Each viewer tracks a cursor into the terminal’s shared bounded suffix. A stale cursor or a resize that can expose older rows requires a replacement checkpoint. Even when `termcore` has no history, a larger grid can pull a viewer’s private [prelude](36-terminal-history.md) into the live screen. No terminal byte stream is recorded to disk for reconnection.

Yield between complete holder frames so a busy PTY cannot starve control requests. A replay follows a moving tail. A new attachment waits for the fixed position observed after its size request. Never retry input or a stop from the earlier connection.

Preserve output order through the final exit. Bound history by lines and bytes. Erasing scrollback must preserve visible cells and pending wrap. Reflow the primary screen on resize and clip the alternate screen. Background reads must omit history lines because herdr-core can scroll the alternate screen for every viewer.

### Every veldr-holder has an owner and ends without one

A stalled node can reconnect. A holder whose launcher disappears before startup, whose socket becomes unreachable or whose terminal has no record must end its program. An explicit core stop covers holders of every protocol version. See [cleanup and retention](../deployment.md#remote-resources).

### Restoring kept terminals

[Recovery](33-workspace-restore.md) can start a new shell at the same address and directory after a core stop or unexpected signal. An ordinary exit code alone cannot establish a shutdown. Apply the same rule to a live exit notification, a holder still in its exit grace period and a matching exit record.

Record explicit termination durably against the original terminal, PID and process start time. A matching user stop takes precedence over recovery. A signal request counts only for the corresponding terminating signal. A resize or continue signal cannot suppress later recovery. A successor may adopt a still-live holder but must never replay a termination request.

Reserve space for the exit record at startup so a full disk need not erase the distinction between loss and intentional closure. Retain the evidence if the final database write fails. Only the exited holder may release its socket. An occupied socket with an inconclusive handshake can still belong to a live program. Report the terminal as lost in memory, preserve its database record and retry on the next adoption. A failed launch may stop only the holder identified by its own startup reply.

### Layout handoff on explicit stop

Before stopping a legacy core, try to carry over the layout. Reserve addresses from terminal records and every saved tab, including legacy tabs a client may skip. If the layout cannot be traversed completely, refuse the import. Commit the layout and allocation floor together. An identical retry preserves the document version. Log a failed import and honor the explicit stop, which ends programs.

### Offline transition

The [local migration command](../deployment.md#switching-an-idle-legacy-terminal-service) requires a drained legacy service. Even an idle hidden chat host from a legacy installation occupies a terminal. A missing reply, an incomplete list or a changed core cannot establish emptiness. An inventory is advisory because the legacy protocol has no atomic drain.

Exclude active and [draining nodes](39-nodes.md#draining-nodes) through the instance locks. Keep older nodes, hubs and direct socket users disconnected. Refuse existing holders or pending internal recovery. Verify both executables and bind the import to the source process, socket, core, layout and terminal addresses.

Reopen the database to verify the import and the highest reserved address, including any higher existing allocation floor. A damaged or exhausted counter must stop migration. Guessing risks directing old input to a new program. Check the source again before shutdown and confirm its exit. An import fingerprint cannot authorize a later stop. No live PTY moves between cores.

### Removing herdr-core

Keep new functionality on the built-in core. Bundling, installing and launching the legacy executable are separate from [interoperability](../architecture.md#compatibility-across-releases) and follow the [terminal core transition release gate](../../RELEASING.md#terminal-core-transition). Preserve adoption of running legacy sessions, their existing executable and stop path, cleanup exemptions for `hc/herdr-core` and `~/.local/state/herdr-core/`, and safe handling of older hubs' installation requests. Report legacy digest information only when applicable so older hubs can accept the built-in core.

## Invariants

Preserve hc generation 1 interoperability, the [holder wire protocol and exit format](../../native/veldr-holder/protocol.h) and compatible database migrations. Keep the holder's stop frame stable even when other messages change. Hide a legacy chat terminal only by its reserved name and label together.

## Security

A core or holder socket gives access to the user's shell. Require private directories, owner-only sockets, checked peer identities and a bounded set of signals. Verify carried executables before launch. Install the holder as `veldr-holder` on every machine so the process is recognizable. Its path must stay stable for [macOS disk access](16-desktop-packaging.md#full-disk-access-and-accessibility-macos). See [migration safeguards](../../SECURITY.md#embedded-herdr-core).
