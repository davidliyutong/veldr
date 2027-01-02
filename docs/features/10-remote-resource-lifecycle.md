# 10 · Remote resource lifecycle

## Context

Several hubs can share a machine. A connection can disappear, a [node](39-nodes.md) can crash, and two node generations can overlap during takeover. Every process needs an owner and an end condition that survives an unclean shutdown. Every file needs a retention policy. [Deployment](../deployment.md#remote-resources) lists the owners, limits and cleanup rules.

## Decisions

### Process ownership

The node can exit after its last client leaves. Terminal programs must survive that exit and the next upgrade. The [terminal core](21-terminal-core.md#every-veldr-holder-has-an-owner-and-ends-without-one) keeps ownership through detached holders or a running herdr-core. The [chat host](37-agent-chats.md#the-chat-host) runs independently of the terminal service and exits when idle.

[VS Code](05-vscode-panes.md) can consume substantial memory for days if its lifetime follows the node. A hub releases the server when idle or when its editor plugin retires. The node checks for open VS Code connections from other hubs before stopping the process. Transfer ownership during node takeover. Before stopping a recorded process, verify its start identity or, for older records, its relationship to the listening socket. A PID can be reused.

Each Rust node owns at most one Machine Extension Host. Active requests and resources such as SQLite handles, GUI sessions and code-server keep it running until their owners release them. Keep the node connection outside the host so unrelated native streams can survive a plugin failure. A chat agent belongs to its [Pipe holder](37-agent-chats.md#process-ownership) for the lifetime of the chat host’s control pipe.

### Work in progress

[Project scans](54-project-statistics.md) and [LaTeX builds](55-latex-studio.md) each have a node-wide concurrency limit. Cancellation can end the caller's wait while a filesystem operation still holds a descriptor. Keep the slot occupied until pending cleanup settles. A reconnect starts fresh session counters without releasing the previous session's work.

### Safe cleanup

An old LaTeX staging directory can belong to a live build on a draining node. Clocks can jump. Cleanup requires a matching directory and marker plus an exclusive lock. Leave replacements and unverified directories alone.

Keep versions in use on [shared homes](40-shared-homes.md). Installing a new build cannot establish that an older one is idle. Refresh usage records while running and expire unused versions by age.

Bound logs during operation because writers can run for weeks. Preserve the tail and truncate in place so existing appenders keep writing to the same file. A concurrent write can be lost during rotation.
