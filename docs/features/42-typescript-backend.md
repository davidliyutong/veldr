# 42 · The backend in TypeScript

## Context

The [backend](../../backend/README.md) shares TypeScript protocol definitions with the clients and can use the agents' SDKs directly. The hub runs on Linux, macOS and Windows. [Nodes](39-nodes.md) run on Linux and macOS, so a Windows hub reaches machines over SSH.

## Decisions

### One executable per platform

Remote machines may lack both a language runtime and internet access. Compiling the hub and node together with Bun gives each target one executable to install and verify. [Desktop packages](16-desktop-packaging.md) carry machine archives separately so every hub executable need not embed every platform.

Linux x64 baseline builds work without AVX2 but require SSE4.2. The musl builds need `libstdc++` and `libgcc`. Check those requirements before deployment. The [machine matrix](../../e2e/machines/README.md) covers older kernels and libraries.

Build identity depends on the executable's digest. Sort embedded checksums and archive members and normalize timestamps and ownership so the build account and directory order cannot change that identity. Verify the compiled payload too. Checking the inputs alone misses an omitted helper.

### The desktop hub

Desktop and headless hubs share the same service composition. The [desktop shell](16-desktop-packaging.md) serves the installed UI and communicates with its hub over private stdio. Even VS Code's WebSocket can use that channel without a loopback listener. Code imported by Electron must use APIs available in Node.

### The machine side

Keep verification at the hub. A machine's downloader can lack certificate checks. The hub checks a release manifest against its own executable. If the release is unreachable, an SSH tunnel can carry the hub's TLS connection. A rejected or truncated response cannot authorize that fallback. Check the machine payload against the trusted digest whether downloaded or uploaded. [Offline mode](09-air-gapped-installs.md) disables both direct and forwarded downloads.

Package both verified terminal executables for [offline migration](21-terminal-core.md#offline-transition). Always adopt a running core. A new packaged installation uses the built-in holder even if an older hub requests herdr-core.

Keep [yamux](02-multi-machine-transport.md) compatible with Node streams. Use RE2 semantics for [agent detection](25-agent-detection.md) because JavaScript regular expressions differ in matching and backtracking. [Program windows](14-gui-windows.md) require native X extensions and frame-rate capture, handled by the [native helper](../../native/README.md).

### The chat host

The node confirms [host replacement](37-agent-chats.md#host-upgrades) because it can check the original process's start identity after the socket changes hands. A dropped connection alone cannot prove a restart.

Run the [journal](37-agent-chats.md#the-chat-host) in a worker. A slow sync or unavailable mount on the host's event loop would stall every chat. Bound outstanding writes and fail a chat on overflow to avoid losing events.

Process ACP notifications in wire order before dispatching later replies. The SDK can discard unfamiliar updates or deliver them asynchronously, allowing a turn to end before its final updates. Use the [pinned Codex schema](../../spec/codex-app-server/README.md) because its app-server omits the `jsonrpc` member many libraries require.

### Claude Code

Use Anthropic's Agent SDK with the user's installed CLI. Redistribution restrictions keep SDK code out of executables, archives and desktop packages. The build checks the compiled executable for accidental inclusion.

Verify both the pinned tarball and its entry module before loading. A machine can use a verified hub upload when it cannot fetch the SDK. The user's npm configuration cannot choose the source. If the selected version is unavailable, leave Claude Code chats unavailable.

The SDK follows Claude Code and is released almost daily, so its version is not tied to a release of the hub. The version a build is tested with is the development dependency's, read when the code is compiled: a second copy of it failed every upgrade. Users can move to a newer version of the same series, by hand or automatically. Automatic updates are off by default because such a version was never tested with the adapter. The hub loads it in a process of its own first, which catches a broken package but not a changed behavior, so rolling back stays one action. An update gives way to a build that carries the same version or a newer one. A version pinned by hand does not. See [offline installation](../deployment.md#air-gapped-networks).

## Invariants

Preserve [herdr-core interoperability and running terminals](21-terminal-core.md#removing-herdr-core) across releases. Other interfaces can require [coordinated upgrades](../architecture.md#compatibility-across-releases). Reject incompatible operations before writing. Protect active sessions and stored data during migration.

All hubs share the node's event loop. Isolate SQLite work and avoid blocking filesystem operations. Some guarded opens and metadata calls remain synchronous, so a stalled mount can still delay every client.

Use fixed-argument native calls because variadic arguments use a different calling convention on macOS arm64. Bind Unix sockets under temporary names before publishing them by rename. Otherwise Bun can unlink a successor's socket when the old listener closes.

## Security

[Download verification](../../SECURITY.md#machines-files-and-downloads) depends on trust in the release publisher. Anyone able to replace release assets can also replace their checksums. Compile without automatically loading local environment or Bun configuration files and strip runtime overrides that could execute other code or expose credentials. See [vault protections](../../SECURITY.md#variable-vault) for secret handling.
