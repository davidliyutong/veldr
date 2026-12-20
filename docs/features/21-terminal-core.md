# 21 · Terminal core

## Context

A machine's terminals must survive SSH loss, hub restarts and [node replacement](39-nodes.md). The built-in core and herdr-core share the hc protocol and the instance's private socket. Clients depend on the same [terminal behavior](22-terminal-protocol.md) across both implementations.

## Decisions

### A pty-holder per terminal

A detached [pty-holder](../../native/pty-holder/README.md) owns the PTY, its process group and a bounded output ring. The node can therefore serve the protocol and keep records in SQLite without making programs depend on its lifetime. A successor attaches to existing holders and replays their output.

Record ownership before spawning. If the database is full, refuse the launch. A live terminal can tolerate failed title or size updates. An unrecorded holder could be mistaken for an orphan on the next adoption. Give every terminal's program the core's socket and its own terminal id in its environment (`TERMINAL_VARS`): the shell integration, the product's command and the chat host find their terminal through them, and nothing fails visibly at spawn when they are missing.

### Whichever core answers is adopted

Always adopt the core answering on `hc.sock`. A connection with an inconclusive handshake still indicates a possible owner. Never publish a replacement over an occupied socket. Serialize takeover through the instance's core lock and release the built-in core before handing over the node listener.

When no core is running, use the built-in implementation if holders survive or the [build](42-typescript-backend.md#the-machine-side) includes the holder. An older hub's preference cannot restart herdr-core after migration. Only a development build lacking the bundled holder can select the fallback.

### Starting and stopping

Passive observers leave a stopped core alone. A client using terminals can start it on demand. Apply a stop or start decision only when its queued command begins on the original connection. A lost reply can follow a successful command.

Keep terminal programs separate from the launching user's own multiplexers and coding agents. Strip inherited session variables, including herdr-core's, so a nested command cannot accidentally take over the product's session. Preserve the terminal's own socket and ID so [local commands](49-terminal-command.md) can reach the node.

### Backpressure from the slowest hop

Return stream credit only as consumers accept output. The holder continues draining its PTY independently. Recover slow readers from bounded history and refresh their screen when output was lost. Register a newly opened channel before reading another frame because its data can immediately follow the reply. A fresh attachment receives a first paint that clears the visible screen while preserving scrollback. No marker separates that paint from subsequent output.

A bounded replay can lose the mouse protocol and alternate-screen entry long before a TUI exits. Preserve persistent modes independently. After truncation or resize, compare the replay at the viewer's geometry with the live grid. Repair only differing rows because the grid retains text but the raw output also carries styling. Leave unfinished sequences adjacent to the next live bytes.

Yield between complete holder frames so a busy PTY cannot starve control requests. A replay follows a moving tail. Keep controls available while it runs and report incomplete history until the holder confirms contiguous delivery. A new connection may resume output but must never retry input or a stop from the earlier connection.

Preserve output order through the final exit. Bound history by lines and bytes. Erasing scrollback must preserve visible cells and pending wrap. Reflow the primary screen on resize and clip the alternate screen. Background reads must omit history lines because herdr-core can scroll the alternate screen for every viewer.

### Every pty-holder has an owner and ends without one

A stalled node can reconnect. A holder whose launcher disappears before startup, whose socket becomes unreachable or whose terminal has no record must end its program. An explicit core stop covers holders of every protocol version. See [cleanup and retention](../deployment.md#remote-resources).

### Restoring kept terminals

[Recovery](33-workspace-restore.md) can start a new shell at the same address and directory after a core stop or unexpected signal. An ordinary exit code alone cannot establish a shutdown. Apply the same rule to a live exit notification, a holder still in its exit grace period and a matching exit record.

Record explicit termination durably against the original terminal, PID and process start time. A matching user stop takes precedence over recovery. A signal request counts only for the corresponding terminating signal. A resize or continue signal cannot suppress later recovery. A successor may adopt a still-live holder but must never replay a termination request.

Reserve space for the exit record at startup so a full disk need not erase the distinction between loss and intentional closure. Retain the evidence if the final database write fails. Only the exited holder may release its socket. An occupied socket with an inconclusive handshake can still belong to a live program. Report the terminal as lost in memory, preserve its database record and retry on the next adoption. A failed launch may stop only the holder identified by its own startup reply.

### Layout handoff on explicit stop

Before stopping a legacy core, try to carry over the layout. Reserve addresses from terminal records and every saved tab, including legacy tabs a client may skip. If the layout cannot be traversed completely, refuse the import. Commit the layout and allocation floor together. An identical retry preserves the document version. Log a failed import and honor the explicit stop, which ends programs.

### Offline transition

The [local migration command](../deployment.md#switching-an-idle-legacy-terminal-service) requires a drained legacy service. Even an idle hidden chat host occupies a terminal. A missing reply, an incomplete list or a changed core cannot establish emptiness. An inventory is advisory because the legacy protocol has no atomic drain.

Exclude active and [draining nodes](39-nodes.md#draining-nodes) through the instance locks. Keep older nodes, hubs and direct socket users disconnected. Refuse existing holders or pending internal recovery. Verify both executables and bind the import to the source process, socket, core, layout and terminal addresses.

Reopen the database to verify the import and the highest reserved address, including any higher existing allocation floor. A damaged or exhausted counter must stop migration. Guessing risks directing old input to a new program. Check the source again before shutdown and confirm its exit. An import fingerprint cannot authorize a later stop. No live PTY moves between cores.

### Removing herdr-core

Keep new functionality on the built-in core. Bundling, installing and launching the legacy executable are separate from [interoperability](../architecture.md#compatibility-across-releases) and follow the [terminal core transition release gate](../../RELEASING.md#terminal-core-transition). Preserve adoption of running legacy sessions, their existing executable and stop path, cleanup exemptions for `hc/herdr-core` and `~/.local/state/herdr-core/`, and safe handling of older hubs' installation requests. Report legacy digest information only when applicable so older hubs can accept the built-in core.

## Invariants

Preserve hc generation 1 interoperability, the [holder wire protocol and exit format](../../native/pty-holder/protocol.h) and compatible database migrations. Keep the holder's stop frame stable even when other messages change. Hide the chat host only by its reserved name and label together.

## Security

A core or holder socket gives access to the user's shell. Require private directories, owner-only sockets, checked peer identities and a bounded set of signals. Verify carried executables before launch and preserve the holder's path for [macOS disk access](16-desktop-packaging.md#full-disk-access-macos). See [migration safeguards](../../SECURITY.md#embedded-herdr-core).
