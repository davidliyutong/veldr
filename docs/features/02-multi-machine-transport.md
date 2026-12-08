# 02 · Multi-machine transport

How the hub reaches each machine's node: over the user's own ssh, one session per machine, with the machine build installed and verified on the way.

## Context

Machines are shared Linux or macOS hosts (amd64, arm64), sometimes with old userlands or no internet, reached over ssh with the user's own `~/.ssh/config`. The hub needs many concurrent channels per machine (terminals, files, program windows, code-server, the VS Code bridge) and also runs on Windows, whose OpenSSH has no ControlMaster. Managing ssh keys and running the machine side on Windows are non-goals: a Windows hub has no local machine, and WSL is added as an ssh machine.

## Decisions

### The system's OpenSSH, one session per machine

- The hub runs the system's `ssh`, so the user's configuration, agent and keys apply unchanged; an ssh library would not honour them.
- One ssh session per machine carries every stream over yamux ([architecture](../architecture.md)), avoiding `MaxSessions` and stream-local forwarding. Rejected: ssh's unix-socket forwarding (a session per stream) and an ssh exec per request (a remote process per call, no streaming).
- The machine side is the hub's own executable (`node`, [39](39-nodes.md), [42](42-typescript-backend.md)), because no runtime (Node, Python) is on every machine. Its version is its executable's digest, so hub and node never disagree on the protocol; a node of an earlier release is taken over.
- The build is downloaded by the machine from the release, else uploaded by the hub, and checked against the release's `SHA256SUMS` before it is renamed into place. A machine that has an older build is reached through it at once while the new one installs behind it, then moves to it ([39](39-nodes.md)).
- Connecting starts only the node; the terminal core starts with the first subscriber that is not passive, so an unused machine gets no process that outlives the hub.

### QUIC upgrade

A ready ssh session may move to QUIC over UDP (`machines.transport`). The default is `yamux`, which every ssh session has; QUIC, which needs UDP to the host and is the newer of the two, is opted into (`quic`, or `auto`, which tries QUIC and falls back silently), and any failure keeps the session on yamux. QUIC is tried only towards a host ssh reaches directly, never through `ProxyJump` or a `ProxyCommand`. The node listens on an ephemeral UDP port for that one upgrade only, accepts one peer with the pinned key and token, and closes the listener ([SECURITY](../../SECURITY.md)).

### ssh login

ssh runs with `BatchMode=yes` and a ControlMaster in a private per-instance directory, so a sign-in done once leaves a master the batch connections reuse. Windows has no ControlMaster, so a Windows hub offers no sign-in and needs keys in the ssh agent and accepted host keys.

- The sign-in prompt runs ssh without a terminal and passes each of its prompts to the page through `SSH_ASKPASS`, showing ssh's own words; the terminal sign-in (`ssh -t` on the hub host) remains for what a prompt does not take.
- A host key question is never passed to a page or answered by the hub: the sign-in ends `host_key` and points to the terminal, where the user accepts the key in their own ssh.
- A connection timeout waits for a manual Retry rather than retrying, except for a few minutes after the machine was ready (a rebooting host).

### Saved sign-in secrets

A password or passphrase is kept only when the user asks and only once ssh has authenticated with it, sealed in the [variable vault](30-variable-vault.md) with the exact prompt it answered, bound to the machine's id and target. A machine keeps one of each kind, a key's passphrase and the account's password both, for a server that wants a key and a password; one kept per machine made such a machine ask every time. Answers to other prompts (one-time codes) are never kept, and an answer ssh asked for again ("Bad passphrase, try again") is replaced by the next one.

- The hub uses them only while the vault is unlocked and no page is signing that machine in, answers each only at the prompt it was saved for and only once per attempt (`NumberOfPasswordPrompts=1`), and refuses every other prompt.
- An attempt secrets were given to that fails forgets the last one given (a passphrase ssh went past was right), so a changed password is offered once and the automatic retries cannot lock an account; a passphrase ssh asks for again is forgotten whatever the end. An attempt that never reached their prompts keeps them and holds off ssh for that machine for a while.

### The machines file

The hub is the one hub of its namespace on its host ([39](39-nodes.md)), so `machines.json` changes under it only by hand: a change is then refused rather than written over the edit, and taken when the hub starts again. Unknown fields and entries are kept on rewrite. Replacing an ssh machine's target gives it a new id (its own settings move with it), so vault grants and what features keep per machine never carry over to a different host.

## Invariants

- Every ssh command puts `--` before the target, and `validTarget` (`backend/kernel/machines/spec.ts`) refuses a leading `-`, whitespace, control characters and shell metacharacters a user's `ProxyCommand` or `Match exec` would expand; the web UI checks the same vectors (`spec/vectors/machines/targets.json`). A refused stored target is never dialed.
