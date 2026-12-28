# 02 · Multi-machine transport

## Context

The hub needs concurrent channels to each [node](39-nodes.md). Linux and macOS hubs can use a private socket for the local machine. Remote machines use the system's OpenSSH so aliases, keys, agents and jump hosts work with the user's configuration. A Windows hub reaches SSH machines only, including WSL distributions running an SSH server.

## Decisions

### The system's OpenSSH, one session per machine

Multiplex streams over one SSH session with [yamux](../architecture.md#hub--node-protocol). Separate SSH channels can exhaust `MaxSessions`, and servers often disable socket forwarding. Increase the receive window for bulk transfers on high-latency links. Count incoming traffic as evidence of liveness because an upload can delay a ping reply on the shared TCP connection.

Bound the data on its way by the delay it adds, not by the windows: ssh takes megabytes from its pipe before the network carries any, so a transfer's window would queue seconds ahead of a terminal's keys on a slow link. The sender confirms delivery with pings behind its data and keeps the queue near 50 ms (LEDBAT). Both directions see one round trip, so a simultaneous upload and download share that delay and each gets less than the link.

A machine without internet access can receive its [verified build](42-typescript-backend.md#the-machine-side) from the hub. An executable digest identifies a build. Check protocol support separately, including while a [node upgrade](39-nodes.md#upgrades-without-interruption) is pending. Connecting to the node must leave a stopped [terminal core](21-terminal-core.md) idle.

### QUIC upgrade

Only attempt an optional UDP upgrade for a direct SSH destination. `ProxyJump` and `ProxyCommand` can reach a different network. Negotiate temporary key pins and a single-use token over the authenticated SSH session. Limit the UDP listener to one connection and a deadline. A failed upgrade leaves yamux available.

A connection reads its transport when it starts. A machine's page shows the transport in use and offers Reconnect, which dials a new session while the machine stays ready and moves to it as when its node drains. A failed dial keeps the current session and the page says so, so trying a transport never takes a working machine offline.

The Rust services link Yamux and QUIC directly. Rust owns the pipes to the system SSH process, with separate flow control for each multiplexed stream. A workspace can reattach to a surviving machine connection only after confirming the same machine, deployment, target and plugin inventory. Reuse the authenticated connection without repeating a command. A different transport or a new SSH connection needs fresh grants.

### SSH login

Routine connections use batch mode. On platforms with ControlMaster, interactive sign-in leaves a private connection for reuse. Forward OpenSSH's own prompts through `SSH_ASKPASS` and retain terminal sign-in for flows it cannot handle. [Windows OpenSSH](../deployment.md#windows) lacks ControlMaster, so prepare the agent and host keys separately.

Keep the hub's known hosts separate so trust decisions in other tools cannot silently change its policy. Initial migration takes only entries for configured targets and their jump hosts. Use `-F` because OpenSSH passes it to jump hosts. A path expanded unquoted in a jump command can split or execute shell syntax. Use a safe path or pass a relative filename from its directory.

Verify each new host fingerprint independently, including jump hosts. Approval must still match the current prompt. Refuse a different key or key type for a known host until the user verifies the rotation and removes the stale entry.

A connection can ask about multiple hosts. Bind each answer and consent to save it to one prompt. Switching machines retires the original sign-in and any terminal fallback. After sleep, probe live connections and allow a short recovery period for networks that take time to return. Slower retries can continue until explicitly stopped. The hub and clients share one [machine state contract](../../packages/hub-contract/src/machine.ts) where connection phases and error recovery (`retrying` vs `stopped`) are mutually exclusive, and shutting down or disabling a machine cancels in-flight dials and pending retry timers permanently.

### Saved sign-in secrets

Save passwords and key passphrases separately in the [vault](30-variable-vault.md#saved-ssh-sign-in-secrets) only on request and after authentication. Never save one-time codes. Bind each answer to the machine ID, target and exact prompt. Use it once per attempt while the vault is unlocked and no interactive sign-in is in progress.

Forget a rejected answer to avoid account lockout during retries. If SSH failed before requesting a saved answer, keep it and delay the next attempt.

### The machines file

Only explicit removal or replacement authorizes persistent plugin cleanup. Save the [cleanup record](../deployment.md#remote-resources) in the same machines file update, even for a temporary SSH machine. Block reuse of the old ID and drain its writers before calling every storage owner. Clear the record only after all owners succeed and the file still matches. A missing entry, unreadable file, filter or disconnect cannot authorize deletion.

Preserve unknown entries and refuse to overwrite external edits. Replacing an SSH target assigns a fresh machine ID so secret access and cached data cannot follow a name to another host.

Confirm against the original target, enabled state and connection. A reconnect invalidates an earlier decision. Preserve list position while the old connection closes. A list update can precede the HTTP reply, so a late reply cannot revive a removed machine or roll back connection state.

## Invariants

Put `--` before the SSH target. Reject option-like targets, whitespace, control characters and shell metacharacters even when loading saved entries. OpenSSH can expand them in `ProxyCommand` or `Match exec`. Keep the UI and hub aligned through the [same validation cases](../../spec/vectors/machines/targets.json).
