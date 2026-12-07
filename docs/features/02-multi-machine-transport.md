# 02 · Multi-machine transport

## Context

Machines are shared Linux or macOS hosts (amd64, arm64), sometimes with old userlands or no internet, reached over ssh with the user's own `~/.ssh/config`. The hub needs many concurrent channels per machine (terminals, files, program windows, code-server, the VS Code bridge) and also runs on Windows ([16](16-desktop-packaging.md)), whose OpenSSH has no ControlMaster.

## Goals / non-goals

Goals: the user's ssh setup unchanged; no listening ports and no runtime dependencies on machines; a bounded number of ssh sessions; the same code path for the local machine.

Non-goals: managing ssh keys; Windows machines; a local machine or an interactive ssh login on a Windows hub.

## Design

### Agent and connection

Each machine runs its platform's machine build, the hub's own executable, whose `node` command serves the agent protocol ([39](39-nodes.md), [42](42-typescript-backend.md#the-machine-side)). A build's version is its executable's digest, so hub and agent never disagree on the protocol; a node of an earlier release is taken over.

`dialSSH` (`backend/kernel/machines/transport/ssh.ts`) probes `uname` and `$HOME` through `/bin/sh -c`, installs the build under `~/.veldr/agent/` unless present (the machine downloads its release archive, else the hub uploads it, `release.ts`; checked against the release's `SHA256SUMS` before it is renamed into place), then runs `node dial`, which pipes ssh's stdin/stdout to the machine's node. A machine that lacks the build but has another (the newest by its directory, `BUILDS_SCRIPT`) is reached through that one at once, once its node answers `hello`, and the build is installed behind it, quietly, while the machine is ready; once it is in place the machine moves to its node, which takes over ([39](39-nodes.md#upgrades-without-interruption)). One yamux session per machine carries every stream ([architecture](../architecture.md#hub--agent-protocol-backendsharedprotoagentproto-streammux)), avoiding `MaxSessions` and stream-local forwarding. Every ssh command puts `--` before the target.

### QUIC

Once an ssh machine is ready on yamux, the hub may move the session to QUIC over UDP without interrupting it (`machines.transport`: `yamux`, the default, `auto` or `quic`; `backend/kernel/machines/transport/quic.ts`, `backend/machine/quic.ts`). Both sides run the QUIC helper of `native/quic`: the node installs the copy its build carries at `<hostDir>/<slug>-quic` (checked by its SHA-256), a headless hub its own copy beside its state, and the desktop app has it beside its hub. The node listens on an ephemeral UDP port only for that upgrade, accepts one peer with the pinned certificate and token, and closes the listener ([SECURITY](../../SECURITY.md)); any failure keeps the session on yamux. `yamux` stays the default until QUIC has had a release of opt-in use; `auto` tries QUIC and falls back silently.

### ssh login

ssh runs with `BatchMode=yes`, keepalives and a ControlMaster in a private per-instance directory under `/tmp` (`controldir.ts`). An interactive login (password, 2FA, host key) done once in the UI's authentication terminal (`GET /api/m/{id}/auth`, `ssh -t` in a PTY on the hub host) is reused by the BatchMode connections. Windows has no ControlMaster, so a Windows hub offers no login terminal (`ssh_login: false`, `501 ssh_login_unsupported`) and needs keys in the ssh agent and accepted host keys.

### Local machine

`dialNode` (`backend/kernel/machines/transport/local.ts`) reaches the local node through its socket, starting it from the build the hub installs where an upload would put it. A Windows hub has no local agent (`LOCAL_SUPPORTED`): its local machine shows `local_unsupported`; WSL is added as an SSH machine. Paths on machines are POSIX (`node:path`'s `posix`).

### Machine states

`backend/kernel/machines/machine.ts`: *disabled*; *connecting*, with the deploy step (`probe`, `download`, `upload`, `install`, `start`) shown in the UI; _auth_required_; *error* with ssh's message and, when the build cannot be deployed, a `failure` code ([42](42-typescript-backend.md#the-machine-side)); *ready* once the agent answers `hello`. SSH connects with a 5 s `ConnectTimeout` and failures retry with randomized exponential backoff starting at 1 s (`retrying: true` while waiting to retry automatically); an ssh timeout waits for a manual **Retry**, except for a few minutes after the machine was ready (a rebooting host). While connecting or automatically retrying, the UI offers only **Stop** (`/ws` `{ t: 'stop', m }`, refused below `operate`) so buttons do not flicker: interrupting cancels the in-flight dial or retry wait and parks the machine (`stopped: true`) for manual **Retry** or **Disable**. Viewers cannot retry or stop, since an attempt may start an ssh login.

### Machines

The local machine, the stored SSH machines and this run's `--ssh` targets (`--machine` selects among them, and the desktop app's development instances connect the local machine only; `selectSpecs` in `backend/hosts/common/compose.ts`). They are stored in `machines.json` beside the settings file, in the data directory of the hub's namespace on its host ([reference](../reference.md#files-and-directories), `backend/kernel/machines/registry.ts`): random ids (they appear in URLs and settings), written whole and atomically after every change, unknown fields kept. The hub reads it when it starts; it is the one hub of its namespace on its host ([39](39-nodes.md#namespaces)), so the file changes under it only by hand. A change then is refused rather than written over the edit (`409 machines_changed`), and the hub takes the file when it starts again; a file that is not a machines file is left alone: the hub starts without its machines and keeps changes in memory, logged.

The UI adds (suggesting the hub host's ssh aliases with only their `HostName` and `User`, `sshconfig.ts`), orders, renames (unique labels), edits an SSH target in place in Settings (`PUT /api/m/:id/target`: atomically replaces the machine with a fresh id at the same order position, preserves a custom label, moves the machine's own settings to the new id (`moveMachine`, [13](13-settings-and-appearance.md#file-and-precedence)) and calls `forget(oldId)` so vault grants and what features keep per machine never carry over to a different host), removes (nothing on the machine is touched), enables and disables machines, refused below `operate` and audited (`backend/features/machines/hub.ts`).

`validTarget` (`backend/kernel/machines/spec.ts`) accepts OpenSSH destinations and refuses a leading `-`, whitespace and control characters, shell metacharacters that a user's `ProxyCommand` or `Match exec` would expand, and more than 255 bytes; the web UI checks with the same vectors (`spec/vectors/machines/targets.json`). A refused stored target is shown in *error* and never dialed; `--ssh` with one stops the hub.

### Terminal core and instances

Connecting starts only the node. The first `/api/v1/term` subscription that is not passive installs this build's herdr-core where it differs and starts it detached from the agent ([21](21-terminal-core.md), [22](22-terminal-protocol.md); `backend/features/terminals/lifecycle.ts`); the hub does so for any subscriber, a viewer's too. The machine's menu starts, restarts or stops it.

`--instance` gives a hub its own namespace unless `--node-instance` says otherwise: its own files on its host and its own state on machines, so daily and development hubs share machines safely ([39](39-nodes.md#namespaces), [40](40-shared-homes.md)).

## Alternatives considered

| Option | Why not |
| --- | --- |
| ssh unix-socket forwarding | One ssh session per stream; needs stream-local forwarding. |
| One ssh exec per request | A remote process per call, no streaming. |
| A helper in Node or Python | Not on every machine. |
| An ssh library instead of OpenSSH | Would not honour the user's ssh config. |
| Starting the terminal core on connect | Unused machines would get a process outliving the hub. |

## Failure modes

- **Authentication needed**: *auth_required* with the authentication terminal (on Windows, instructions and **Retry**).
- **Network loss**: the yamux keepalive ends the session and the hub reconnects; a control master that died silently is stopped (`ssh -O stop`) so the next attempt does not hang.
- **Terminal core unreachable**: the machine stays *ready* with an `hc` error code; the hub retries and the menu offers start or restart.
- **Undeployable build**: *error* with its `failure` code, which the UI explains.
- **Hijacked control directory**: refused unless owned by the user with no group or other access ([08](08-web-access-and-security.md)).

## Testing

- `backend/kernel/machines/transport/` (`transport.test.ts`, `deploy.test.ts`, `release.test.ts`): ssh arguments, error classification, control directory, deployment over ssh and locally.
- `backend/kernel/machines/machines.test.ts`, `backend/features/machines/hub.test.ts`, `sshconfig.test.ts`: the machines file and an edit on disk (`a file changed on disk refuses changes`, `a file changed on disk`), targets from the shared vectors, the endpoints and their guards.
- `backend/machine/agent.test.ts`, `backend/features/terminals/terminals.test.ts`: the terminal core's lifecycle.
- `make e2e` (`e2e/tests/ssh.spec.ts`): an OpenSSH container added from the dialog, dropping and coming back, nothing of the instance left after it stops.
