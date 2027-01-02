# 22 · Terminal protocol for clients

## Context

Desktop and [mobile](53-mobile-pwa.md#terminals) emulate terminals at the client. They need raw output and independent input for several viewers. A [dedicated channel](../architecture.md#terminals) across machines keeps terminal traffic from delaying settings and agent events.

## Decisions

The desktop and mobile clients use the same frame codec. The Rust hub carries viewer data directly and checks its frame layout against that contract. The built-in core advertises checkpoint support. Translate a running herdr-core’s original stream without sending it any new operations. Each viewer owns its acknowledgement policy. A fixed-size credit frame names the stream and the number of bytes consumed. This lets the native bridge return credit directly without interpreting terminal commands or their replies.

### Calls and records

Expose only approved terminal and document methods. Bind each request to its machine and refuse the core's own routing parameter. Passing the entire [core protocol](21-terminal-core.md) through would expose unrelated file, process and server operations.

Exclude terminals of other machines and [legacy hidden terminals](37-agent-chats.md#the-chat-host) from snapshots, events and direct requests. A reserved label alone proves nothing because any program can set it. Audit refused calls.

Preserve the core's records where possible and add [agent detection](25-agent-detection.md). A replacement marker can explain why a shell changed. Its absence cannot prove continuity. Creation times can distinguish reused PIDs. None of these observations authorizes [resuming an agent](33-workspace-restore.md).

### One backend per machine

Share one core connection per machine and hub. Publish the initial snapshot and subsequent events in order so a new subscriber cannot miss or duplicate a change. When the core reports missed events, replace the subscriber's terminals with the snapshot it carries rather than patching them: sequence numbers restart with the core, so they cannot be compared across its restarts. After the last subscriber and hub observer leave, the connection can close while programs keep running.

Workspace replacement closes the terminal channel and releases its viewers. The client reconnects, subscribes and attaches to the surviving terminal through the ordinary checkpoint path. Never replay pending input or calls with an unknown outcome.

Bind calls, attach capacity and input callbacks to the current connection. A late response cannot use or release a replacement connection's slot. Register each stream before resolving its attach request because output can arrive immediately. Forget pending input and scrollback previews when their client scope ends.

### Terminal checkpoints and ordered changes

An attachment carries either a request for a checkpoint or the position of an intact emulator. Positions count PTY bytes and grid changes within one terminal epoch. A replacement emulator, node or program needs a new baseline. An output frame must start at the position already applied. Never apply a partial suffix or infer state from a quiet period.

The hub binds the epoch before forwarding data. After a short disconnect, a replay boundary separates missed output from live effects. During checkpoint transfer the active screen becomes usable before older history arrives. Only a complete, validated checkpoint or replay can be resumed.

### Credit from the drawing client to the program

Credit covers the full binary payload. Visible panes acknowledge live changes after drawing. Hidden panes and decoders waiting for a complete record return credit as they consume it, so a checkpoint larger than the window can finish. Cap acknowledgements at outstanding output. Bound pending calls, attaches and unsent data separately.

### Passive subscriptions

Reading the phone's home list must leave stopped cores alone. A passive subscription can follow a running core and report its absence. A later active subscription can start it. A passive read cannot downgrade an active subscription.

### The hub's own observers

A connected device needs agent updates even without a terminal pane. [Notifications](53-mobile-pwa.md#notifications) can also reach an offline phone. While a registered device is connected or an eligible push destination exists, observe all enabled machines. These observers cannot start a stopped core. Background reads must omit history because herdr-core can scroll an alternate-screen program for every viewer.

### Typing without sizing

A zero-by-zero attachment leaves terminal size unchanged and still accepts input. This lets a phone follow a desktop terminal without reflowing it. An observing attachment cannot type, resize, change focus or mark an agent's turn as seen.

### The last viewer's stream is parked

The core takes its size from attached streams. Dropping the last viewer can reset a full-screen program to headless dimensions and force another redraw on return. Keep the last sizing stream attached but unread until another takes over, the program ends or the backend disconnects.

### Environment and file requests

Use the machine's [display](14-gui-windows.md) and optional SSH session environment when launching programs. Keep [vault secrets](30-variable-vault.md#workspace-preset-injection) out of the launch record because herdr-core persists it.

Route [file requests](49-terminal-command.md) to the client that last typed into the terminal. Only an opted-in window of the same user can receive them. Automatic terminal responses cannot determine that destination.

### The layout document

Clients write only [shared structure](04-layout-and-keyboard.md#one-layout-document-per-machine). The hub rejects local view fields in a layout write and treats plugin payloads as opaque. Compare the revision last read on every write, including the one-time upgrade of an earlier layout. Readers of the same old revision must derive the same tab and split identities so the device that loses the write race can still restore its view.

Preserve unknown fields and node kinds. A partial or future layout can display recognizable tabs. Only a complete, acknowledged revision can establish that a pane has gone or authorize a replacement write. [Recovery on an empty core](33-workspace-restore.md#restoring-the-layout) starts from the last confirmed layout because a disconnect can hide a rejected edit. The hub reads layout for [collaboration](47-agent-collab.md) and phone notifications.

See [terminal safeguards](../../SECURITY.md#terminals-and-program-windows) for the protocol boundary.
