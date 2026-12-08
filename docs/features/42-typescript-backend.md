# 42 · The backend in TypeScript

The hub and the machine side are one TypeScript code base under `backend/` ([its README](../../backend/README.md) has the layers and their rules), which Bun compiles into one executable per platform that is both the hub and that platform's machine build.

## Context

TypeScript is the language of the web UI, the desktop shell and the end-to-end tests too: the wire protocols' types (agentproto, chatproto, settings) are written once, and the chat host drives Claude Code and ACP agents through their official TypeScript SDKs.

Platforms: the hub runs on Linux, macOS and Windows; the machine side on Linux and macOS only. Bun's x86-64 runtime needs SSE4.2 and its musl builds need `libstdc++` and `libgcc`, so a machine without them is refused (`cpu_unsupported`, `libs_missing`); x64 Linux builds are Bun's baseline builds (no AVX2). The machine matrix ([e2e/machines](../../e2e/machines/README.md)) runs the machine side on kernels and C libraries as old as CentOS 7's.

## Decisions

### One executable per platform

`bun build --compile` makes one file per platform (Linux x64 and arm64 each for glibc and musl, macOS x64 and arm64, and a Windows build that is the hub alone), which users run as the hub and machines run as their node; a release publishes each platform's archive with its licenses and `SHA256SUMS`. Rejected:

- **A separate machine side in Go**: smaller uploads (about 16 MB), but the chat host and its adapters in a second language and the protocol types duplicated.
- **The Bun runtime and a bundle of the machine side apart**: smaller updates, but a launcher script, two pinned downloads and two files to check per node.
- **A machine executable apart from the hub**: about 30 MB smaller, but two programs per platform, and a hub could not carry the digests of builds made from its own release.
- **Every platform's build embedded in each hub**: about 300 MB more per hub; the release serves them, and the desktop app carries the archives beside its hub ([16](16-desktop-packaging.md)).
- **Bare executables as release assets**: one more file per platform, without the licenses.

No executable carries the web UI: the desktop app does, and serves it to its windows ([16](16-desktop-packaging.md)).

### The desktop hub

The desktop app's hub is the same executable (`desktop`), spawned by the Electron main process over multiplexed stdio rather than a loopback port ([16](16-desktop-packaging.md) has why, and why the windows' origin is an intercepted `https:` one). Both hub modes compose the hub alike (`backend/hosts/common/compose.ts`) and differ only in how requests reach it. code-server's frames get a channel-backed WebSocket, so the app needs no loopback listener for VS Code either.

What the Electron shell imports (`shared/`, `kernel/`, `hosts/common`, `hosts/desktop` and the features' hub sides) uses Node's modules only, so the shell runs the bridge and multiplexer as they are.

### The machine side

- **Linux and macOS only, under Bun.** A Windows hub reaches SSH machines only; paths on machines are POSIX.
- **Libraries for what they do, with two exceptions.** yamux is our own implementation of hashicorp/yamux's protocol over Node streams (`backend/shared/proto/yamux.ts`), since the maintained one is bound to libp2p's stream framework. Agent detection's rules run on re2js ([25](25-agent-detection.md)): herdr's rules are written for RE2's semantics, which JavaScript's RegExp reads otherwise (`\s`, case folding, `\A`) and runs with backtracking, where RE2 runs in linear time.
- **Native work stays native.** Program windows' X client, capture and encoding run at frame rate in the GUI helper, a static Zig executable built from `native/` ([14](14-gui-windows.md), [native/README.md](../../native/README.md)), not in TypeScript (the `x11` package also lacks MIT-SHM and X-Resource).
- **Machines get their build from the release, verified by the hub.** The hub takes the manifest only from where it can verify it (an operator's `--agent-dir`, its cache, its own HTTPS to the release, else that same TLS carried through the machine by `ssh -W`); the machine downloads its archive itself, else the hub uploads it, and every copy is checked against the manifest. A machine's own download of the manifest is never used, since one an attacker on its path gave it could not be told from the release's (BusyBox's wget may not verify certificates). When no source has the build the machine is refused `build_unavailable` with what each source said, rather than run anything unverified ([SECURITY.md](../../SECURITY.md), the machine side's row, has the chain of trust; [deployment](../deployment.md) the operator's view).
- **Across releases**: agentproto, the terminal cores' hc protocol, the chat host's protocol and yamux stay wire-compatible, and a node of an earlier release is taken over by this build's node ([39](39-nodes.md), AGENTS.md rule 7); databases and files of earlier releases are read as they are.

### The chat host

The chat host ([37](37-agent-chats.md)) is the `chat-host` command of the same executable, run on one thread without locks: a chat is a state machine whose agent calls and permissions are promises, each connection a bounded queue.

- **The journal runs in a worker thread** (`host/journal.ts`): on the host's thread a write that waits (a dead network mount, a slow sync) would stop every chat's output and connection. What waits for the journal is bounded; past that, the chats that make more fail rather than lose events.
- **ACP on its official SDK, pinned**, with the agent's notifications handed on before the SDK sees them, since the SDK drops updates its stable schema refuses and dispatches asynchronously (`acp/rpc.ts`).
- **Codex's app-server typed from its pinned schema** (`spec/codex-app-server`, whose README says how to move versions; `make check` fails when the generated types drift). Rejected: Codex's own `generate-ts` or json-schema-to-typescript (hundreds of files to rewrite, or a dependency tree); a JSON-RPC library (they require or add the `jsonrpc` member Codex omits).

### Claude Code

The adapter runs each session through Anthropic's Agent SDK with the user's own `claude`. Rejected: a hand-written Claude Code client (the SDK follows Claude Code's releases); reading Claude Code's messages beside the SDK (everything decoded twice).

**Fetched, not shipped.** The SDK's license reserves all rights and the product is MIT, so no executable, archive or app carries it: `backend/scripts/build.ts` refuses an executable that holds its code, and outside tests only its types are imported (`scripts/check.sh`). A machine gets the pinned tarball when a Claude Code chat needs it: it downloads it itself, else the hub uploads it from a `--seed-dir`, its cache or its own download, every copy checked against the pinned integrity (the build's `backend/features/chat/claudesdk.ts`, which Settings › Dependencies may replace with an override or a signed manifest's pin). Rejected: the SDK from the machine's npm (machines have no npm, and the user's npm configuration would choose the source). A machine that cannot get it refuses Claude Code chats (`sdk_unavailable`); no other copy is ever used.

## Invariants

- The node serves every hub on one thread: nothing a user or a mount controls is waited for on it (asynchronous file and git reads, SQLite in worker threads, files opened `O_NONBLOCK` and read only when regular). Some guarded opens and metadata calls of the files feature are still synchronous, so a mount that stops answering at one of them holds the node ([SECURITY.md](../../SECURITY.md), "One thread for every hub").
- The machine side calls no variadic C function through `bun:ffi` and binds every socket under a temporary name before renaming it into place (AGENTS.md, Gotchas).
- No executable, archive or app contains the Agent SDK's code (`backend/scripts/build.ts`, `scripts/check.sh`).

## Security

A machine build is as trustworthy as its release: whoever can replace the release's assets can replace `SHA256SUMS`, and the checks protect against damage and the machine's network path, not against the release. The executable is compiled without loading a `.env` or `bunfig.toml` and drops the variables that would make it run other code (`backend/shared/lib/bunenv.ts`). The vault's key in memory is [SECURITY.md](../../SECURITY.md)'s ("Variable vault", "File and key").
