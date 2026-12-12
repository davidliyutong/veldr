# 02 · Multi-machine transport

How the hub reaches each machine's node: over the user's own ssh, one session per machine, with the machine build installed and verified on the way.

## Context

Machines are shared Linux or macOS hosts (amd64, arm64), sometimes with old userlands or no internet, reached over ssh with the user's own `~/.ssh/config`. The hub needs many concurrent channels per machine (terminals, files, program windows, code-server, the VS Code bridge) and also runs on Windows, whose OpenSSH has no ControlMaster. Managing ssh keys and running the machine side on Windows are non-goals: a Windows hub has no local machine, and WSL is added as an ssh machine.

## Decisions

### The system's OpenSSH, one session per machine

- The hub runs the system's `ssh`, so the user's configuration, agent and keys apply unchanged; an ssh library would not honour them.
- One ssh session per machine carries every stream over yamux ([architecture](../architecture.md)), avoiding `MaxSessions` and stream-local forwarding. Rejected: ssh's unix-socket forwarding (a session per stream) and an ssh exec per request (a remote process per call, no streaming).
- yamux keepalive is traffic-aware: any inbound data, window-update or ping frame refreshes liveness, and a ping timeout ends the session only when the link stayed silent. Rejected: requiring a `T_PING` reply within a fixed timeout regardless of inbound traffic, which dropped the machine's whole session and open terminals whenever bulk uploads queued behind TCP on a slow uplink. Bulk file upload/download streams expand their yamux receive windows so high-RTT links are not capped by the default stream window.
- The machine side is the hub's own executable (`node`, [39](39-nodes.md), [42](42-typescript-backend.md)), because no runtime (Node, Python) is on every machine. Its version is its executable's digest, so hub and node never disagree on the protocol; a node of an earlier release is taken over.
- The build is downloaded by the machine from the release, else uploaded by the hub, and checked against the release's `SHA256SUMS` before it is renamed into place. A machine that has an older build is reached through it at once while the new one installs behind it, then moves to it ([39](39-nodes.md)).
- Connecting starts only the node; the terminal core starts with the first subscriber that is not passive, so an unused machine gets no process that outlives the hub.

### QUIC upgrade

A ready ssh session may move to QUIC over UDP (`machines.transport`). The default is `yamux`, which every ssh session has; QUIC, which needs UDP to the host and is the newer of the two, is opted into (`quic`, or `auto`, which tries QUIC and falls back silently), and any failure keeps the session on yamux. QUIC is tried only towards a host ssh reaches directly, never through `ProxyJump` or a `ProxyCommand`. The node listens on an ephemeral UDP port for that one upgrade only, accepts one peer with the pinned key and token, and closes the listener ([SECURITY](../../SECURITY.md)).

The QUIC helper shares one stdio pipe across all streams and datagrams, so flow control across stdio uses bidirectional per-stream byte credit (`STREAM_CREDIT`, with a minimum per-frame charge matching Go's byte-bounded, non-blocking per-stream write queue). Rejected: fixed-slot per-stream channels and pausing the shared `stdout` pipe, under which a slow stream froze sibling streams, datagrams, and `STREAM_RESET` cancellations ([native/quic](../../native/quic/README.md)).

### ssh login

ssh runs with `BatchMode=yes` and a ControlMaster in a private per-instance directory, so a sign-in done once leaves a master the batch connections reuse. Windows has no ControlMaster, so a Windows hub offers no sign-in and needs keys in the ssh agent and host keys accepted in its own known hosts (`ssh -F` with the hub's config, [deployment](../deployment.md#windows)).

- The sign-in prompt runs ssh without a terminal and passes each of its prompts to the page through `SSH_ASKPASS`, showing ssh's own words; the terminal sign-in (`ssh -t` on the hub host) remains for what a prompt does not take.
- **The hub keeps its own known hosts**, apart from the user's: every ssh it runs reads a config the hub writes (`-F`), which names the hub's file, no global one and `StrictHostKeyChecking ask`, then includes the user's and the system's configuration, so aliases, ProxyJump, keys and agents work unchanged. `-F` rather than `-o`, since ssh passes `-F` on to a ProxyJump's ssh and no `-o`; the file sits in the control directory, whose path has no spaces, since ssh writes it unquoted into a ProxyJump's command. On Windows there is no control directory and the file sits beside `settings.json`; whenever its path contains whitespace or metacharacters (such as a Windows username with spaces), the hub spawns ssh with `cwd` set to that directory and passes relative `-F ssh_config`, which every ProxyJump hop inherits cleanly. Sharing the user's file was rejected: a key the user accepts for one tool would be the hub's, and the hub would write the user's file. The first start of a release that keeps its own takes the lines the user's files have for the machines already configured and their jump hosts, as `ssh -G` resolves them, so an upgrade asks nothing; nothing is taken after.
- **A key never seen is asked about in the sign-in**, with its fingerprint, when ssh asks about the target or one of its ProxyJump hops; an administrator trusts it, and the hub answers ssh's own `yes` once the fingerprint sent is the one ssh asked about. Whoever trusts a key vouches for every later connection, and the hub's machines are an administrator's to vouch for, so others are shown the question and may only decline, and their terminal sign-in runs with `StrictHostKeyChecking=yes`. Trust only in the app on the hub's own computer was rejected: a headless hub has none, and a paired administrator's view of the fingerprint comes from the hub it paired with, which is not who the check guards against. A key of another type for a host already known is refused like a changed one: it is what someone between the hub and the machine would offer. A changed key is refused (ssh does not ask); Settings › Machines › Known Hosts removes the old entry. The hub reads and lists the file and computes fingerprints itself, without `ssh-keygen`.
- **A hub host without ssh** reaches the local machine and serves everything else; each ssh machine fails `ssh_missing` until ssh is installed, checked at each dial, and the UI says how to install it. A built-in ssh client was rejected: it would lose the user's configuration, ProxyJump, agents and ControlMaster, and add a large attack surface of the hub's own.
- A connection timeout retries quickly during a bounded recovery window after the machine was ready or after OS wake-from-sleep (for a rebooting host or a VPN tunnel such as NetBird re-handshaking after wake), then keeps slow periodic retries (15 s up to 120 s) until it connects or the user explicitly stops it; clicking Retry wakes a waiting machine immediately. On OS wake (`powerMonitor` `resume`), the desktop shell calls `POST /api/machines/resume` so live SSH sessions are probed immediately instead of waiting out idle keepalive timeouts, saved-secret cooldowns clear, and retrying machines enter a fresh fast-recovery window.

### Saved sign-in secrets

A password or passphrase is kept only when the user asks and only once ssh has authenticated with it, sealed in the [variable vault](30-variable-vault.md) with the exact prompt it answered, bound to the machine's id and target. A machine keeps one of each kind, a key's passphrase and the account's password both, for a server that wants a key and a password; one kept per machine made such a machine ask every time. Answers to other prompts (one-time codes) are never kept, and an answer ssh asked for again ("Bad passphrase, try again") is replaced by the next one.

- The hub uses them only while the vault is unlocked and no page is signing that machine in, answers each only at the prompt it was saved for and only once per attempt (`NumberOfPasswordPrompts=1`), and refuses every other prompt.
- An attempt secrets were given to that fails forgets the last one given (a passphrase ssh went past was right), so a changed password is offered once and the automatic retries cannot lock an account; a passphrase ssh asks for again is forgotten whatever the end. An attempt that never reached their prompts keeps them and holds off ssh for that machine for a while.

### The machines file

The hub is the one hub of its namespace on its host ([39](39-nodes.md)), so `machines.json` changes under it only by hand: a change is then refused rather than written over the edit, and taken when the hub starts again. Unknown fields and entries are kept on rewrite. Replacing an ssh machine's target gives it a new id (its own settings move with it), so vault grants and what features keep per machine never carry over to a different host.

## Invariants

- Every ssh command puts `--` before the target, and `validTarget` (`backend/kernel/machines/spec.ts`) refuses a leading `-`, whitespace, control characters and shell metacharacters a user's `ProxyCommand` or `Match exec` would expand; the web UI checks the same vectors (`spec/vectors/machines/targets.json`). A refused stored target is never dialed.
