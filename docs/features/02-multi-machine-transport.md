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

ssh runs with `BatchMode=yes`, keepalives and a ControlMaster in a private per-instance directory under `/tmp` (`controldir.ts`). A machine ssh cannot authenticate without the user is *auth_required*; a sign-in done once leaves the ControlMaster the BatchMode connections reuse. Windows has no ControlMaster, so a Windows hub offers no sign-in (`ssh_login: false`, `501 ssh_login_unsupported`) and needs keys in the ssh agent and accepted host keys.

There are two ways to sign in, both running the user's own ssh on the hub host:

- **The prompt** (`POST /api/m/{id}/auth/login`, `backend/features/machines/sshlogin.ts`, `web/src/components/SshPrompt.tsx`), which **Sign in…** opens. The hub runs ssh without a terminal; ssh asks through `SSH_ASKPASS`, a script in the control directory that runs the executable's `ssh-askpass` command, which passes each prompt to the hub over a socket of that sign-in (`backend/kernel/machines/transport/askpass.ts`: the directory `0700`, the socket `0600` behind a token only that ssh's environment holds, removed when the sign-in ends). The page shows ssh's own words, one question at a time, titled by what ssh asks for: the account's password, a key's passphrase (an empty answer skips the key), or anything else (a one-time code). A request per answer returns the next prompt or how the sign-in ended (`denied`, `host_key`, `timeout`, `cancelled`, `failed` with ssh's last words). A prompt waits two minutes for its answer and a sign-in five in all; a new sign-in or leaving the dialog ends the one under way.
- **The terminal** (`GET /api/m/{id}/auth`, `ssh -t` in a PTY on the hub host), which the prompt's **Use the terminal…** opens: for what a prompt does not take. A host key question is never passed to a page or answered by the hub (the sign-in ends `host_key` and points at the terminal), and a hub of an earlier release, which has no prompt, gets the terminal at once.

#### Saved sign-in secrets

A password or passphrase prompt has **Remember this password** (off by default). Ticked, the answer is kept once ssh has authenticated with it, never before: sealed in the [variable vault](30-variable-vault.md#saved-ssh-sign-in-secrets) with the prompt it answered, one per machine, bound to the machine's id and target. It is in no other file, log, audit record or answer; pages learn only its kind and when it was saved (`GET /api/m/{id}/auth/secret`). Answers to other prompts are never kept. The box is disabled with a hint while the vault is locked or has no passphrase, and absent while its plugin is off; an answer that could not be kept after all is said in a toast (`save_error`).

When a dial ends *auth_required* (`dialWithLogin`, `Machines.storedLogin`), the hub signs in itself before the machine asks its user:

- Only while the vault is unlocked and on, and no page signs that machine in; the secret is given to ssh only after its release is recorded in the vault's access log (tool `ssh`).
- ssh's prompt the secret was saved for, word for word, is answered with it, once (`NumberOfPasswordPrompts=1`); every other prompt is refused, so ssh skips a key whose passphrase it asks first and fails at a one-time code.
- ssh authenticated: the dial runs once more. An attempt the secret was given to and that failed removes it (`machine.ssh.secret_forgotten`): a changed password is offered once, and no retry of the machine's 30 s *auth_required* loop can lock an account. An attempt that never reached the prompt (a host key question, a network failure) leaves it, and the hub runs no ssh with it for that machine for five minutes or until a page signs the machine in.
- A locked vault changes nothing from before: the machine is *auth_required*, the prompt says a saved sign-in waits for the vault, and the next attempt after the unlock uses it.

A machine's settings page shows **Saved sign-in** (which kind, since when) with **Forget** (`DELETE /api/m/{id}/auth/secret`, asked first; no key needed). Removing a machine or replacing its target removes its secret. All of it is the machine's management: `operate` or above, category `machines` (no phone).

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

- **Authentication needed**: *auth_required* with the sign-in prompt and the terminal behind it (on Windows, instructions and **Retry**); with a saved sign-in secret and an unlocked vault the hub signs in itself first.
- **Saved secret refused** (the password changed): forgotten after that one attempt; the machine asks again and offers to remember the new one.
- **OpenSSH before 8.4 on the hub host**: ssh ignores `SSH_ASKPASS_REQUIRE`; the prompt still works where ssh uses `SSH_ASKPASS` without a terminal (the hub gives it none and sets `DISPLAY`), else the sign-in ends `denied` and the terminal signs in.
- **Network loss**: the yamux keepalive ends the session and the hub reconnects; a control master that died silently is stopped (`ssh -O stop`) so the next attempt does not hang.
- **Terminal core unreachable**: the machine stays *ready* with an `hc` error code; the hub retries and the menu offers start or restart.
- **Undeployable build**: *error* with its `failure` code, which the UI explains.
- **Hijacked control directory**: refused unless owned by the user with no group or other access ([08](08-web-access-and-security.md)).

## Testing

- `backend/kernel/machines/transport/` (`transport.test.ts`, `deploy.test.ts`, `release.test.ts`): ssh arguments, error classification, control directory, deployment over ssh and locally.
- `backend/kernel/machines/machines.test.ts`, `backend/features/machines/hub.test.ts`, `sshconfig.test.ts`: the machines file and an edit on disk (`a file changed on disk refuses changes`, `a file changed on disk`), targets from the shared vectors, the endpoints and their guards.
- `backend/machine/agent.test.ts`, `backend/features/terminals/terminals.test.ts`: the terminal core's lifecycle.
- `make e2e` (`e2e/tests/ssh.spec.ts`): an OpenSSH container added from the dialog, dropping and coming back, nothing of the instance left after it stops.
