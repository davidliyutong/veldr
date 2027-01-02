# Security

## Threat model

**Pair a device only if you would give its holder a shell on the hub host and every connected machine.** Trust is all or nothing: there are no roles, scopes or restricted devices.

- Every paired device, phones included, can run programs, manage machines, change settings and pair other devices. A client that shows fewer controls still has the same access.
- Installing a ZIP grants its code the account’s access, including execution on connected nodes for machine entries and workbench access for UI entries. Install only packages from sources you trust. The processes provide fault isolation. Package checksums detect corruption and identify the installed bytes. They do not authenticate the publisher.
- A program running as the hub's operating system account can use its local sockets, edit its files and use its SSH connections.

Use separate accounts and hubs for people who should have different access.

The trust boundary includes the hub host, its operating system account, its machines and its plugins. Other local users, web pages, terminal output, files and the network are outside it. Protect backups like the original data. Revocation ends future access through a device key. It cannot recall copies, invalidate other keys or undo changes already made.

## What the code enforces

### Remote mode and hublink

A hub opens no TCP port by default. Publish it explicitly in [Remote Access](docs/deployment.md#remote-mode-hublink) or with a startup flag. Keep SSH and firewall policy appropriate for the machines you expose.

- [Noise IK](docs/features/46-remote-mode.md) authenticates a device and pins the hub key across SSH, WSS and WebRTC. Only a paired key can open a workspace session. The hub takes identity from the transport alone. Host and Origin headers, proxies, loopback and device names cannot establish it. The hub and desktop use the same Rust implementation for Noise and multiplexing, linked into the hub and loaded by Electron. Session traffic keys stay in that implementation. The Mobile PWA remains an independent browser peer.
- The built-in desktop uses private stdio (L1-only without Noise). On Linux and macOS, only direct same-user access to the private `client.sock` can enter the management protocol for local pairing and device management. A restricted SSH command running `veldr dial` gets only the relay, and a pairing made through it still gives full access.
- An unknown key can only ask to pair. The one-time code travels inside Noise and binds to the first device key that claims it. Check the fingerprint on both screens before approving: a device name or a familiar hub name proves nothing about the key.
- The Rust device registry reads the authenticated key directly from SQLite and checks the pairing ID again at final admission. Ordinary workspace SQL cannot change pairing rows. Revocation holds the admission lock through the database commit and retirement of the device’s sessions. A failed commit leaves the pairing intact. If confirmation is lost, query the pairing list before trying again. A phone must demonstrate liveness before replacing its older session, because a first Noise message can be replayed. Removing a hub on a phone revokes the phone at the hub first; only an explicit "forget on this phone only" after an unconfirmed revocation leaves the device registered there.
- A corrupt or symlinked hub identity stops startup instead of being replaced.
- Hub identity, WSS and Cloud credentials are private files. Desktop device keys are in the system credential store, a phone's are non-extractable WebCrypto keys. Compromise of the device, or of the origin serving the phone app, still lets an attacker use them.

### Cloud and remote devices

The [Cloud](docs/features/53-mobile-pwa.md) is optional, and the hub ships without a Cloud address. Cloud sign-in, leases and signaling never replace the hub's device check. A Cloud QR registration requires proof of possession and explicit fingerprint confirmation. After an interrupted registration, check both device lists before trying again.

A compromised directory can substitute a key on first use. Compare the hub and device fingerprints independently of Cloud on both trusted endpoints before approving. Both WSS and WebRTC authenticate the pinned identity. The client checks the hub ID over that encrypted session before opening a workspace. The service and any TURN relay can observe metadata or prevent connections.

The device-code verification page belongs to the configured service. The desktop main process encrypts its account token and independent Cloud device keys with system safe storage. The built-in hub receives only its publisher registration over private stdio. The registration can be revoked separately and cannot open a workspace. The local management socket accepts Cloud commands only from its unrelayed owner.

Removing a Cloud pairing requires the caller’s authenticated device key and the original pairing identifier. Forgetting it locally leaves the remote outcome unverified.

Revocation also closes established WebRTC sessions, which can outlast their signaling socket. Push messages are encrypted for the phone on the hub; the relay sees routing and delivery metadata. Treat the origin serving the PWA as trusted code, and keep Cloud administrator credentials and the bootstrap secret private.

Terminal input and quick approvals are never replayed after a disconnect. A lost answer does not prove that a command failed: check its effect before repeating it.

### Desktop and web content

The desktop shell serves the installed UI to sandboxed, context-isolated windows. The main process validates senders, origins and payloads before handing out native operations. Only the registered workbench top frame can request a local extension port. Main checks the installed extension ID before transferring the direct port. Workspace extension traffic uses the hub’s private child pipes and opens no additional listener.

For HTTP requests and channel opens, the shell and hub reject malformed paths and paths whose raw, router-decoded and fully decoded forms disagree on the destination. The shell serves only declared files and navigation paths outside `/api`, on GET or HEAD without an upgrade. The built-in hub owns `/api/ui` and its descendants, including upgrades. If that hub is starting or disconnected, the request fails locally. All remaining requests go to the hub bound to the window, over its authenticated hublink session for a remote hub.

A remote window gets a read-only view of local capabilities such as dictation. Its **Restart Plugins** command affects only the remote hub. The isolated [VS Code](docs/features/05-vscode-panes.md) partition may access only the proxy, status and start routes for its bound machine, with the methods allowed by the installed app. The shell blocks the workbench’s port proxy. A remote declaration cannot expand this access. The hub reserves these routes across plugin removal and replacement so unrelated handlers cannot inherit workbench access.

A detached tab inherits the opener's origin and may inherit its preload. Neither grants it native IPC or a hub MessagePort. The desktop bridge accepts calls only from the main window’s registered top frame. It resolves a child as a target only after verifying the opener. The hub channel also accepts frames of registered program windows on their own hub origin and isolated VS Code guests through their separate origin and machine checks. Unknown senders and unregistered frame trees are denied.

Opening a blank child consumes a short-lived grant bound to the opener document and hub. Menu commands, native view handoff and close requests travel through the opener. A close answer must match the outstanding request. Navigating the opener revokes its grants and closes its children.

The child disallows scripts, embedded content and further popups. First-party UI checks reject embedded frames outside the playground. Content policy alone cannot prevent a blank subframe, and a navigation started by the main process can bypass cancellable events. An unexpected navigation in any child frame destroys the auxiliary window and the workbench takes its tab back.

[Browser panes](docs/features/32-browser-and-ports.md) run without the app preload and cannot navigate to the app's origin. Web Apps use distinct profile partitions. A layout describes known objects and cannot create a partition or start a port forward. Forwards listen on loopback, where other processes on the desktop host may reach them. Revoking the device retires its listeners on both address families, including any pending accepts. While a [proxy rule](docs/features/32-browser-and-ports.md#hosts-through-a-node) is enabled, a loopback SOCKS listener carries connections to the hosts the user named, and to no others, through their node. The node refuses destinations that resolve to its own loopback or link-local addresses. The audit log records the machine and port but not the host. [VS Code](docs/features/05-vscode-panes.md) extensions and a workspace's tools can execute code on the machine.

Treat Markdown, terminal links, output and filenames as untrusted. Rendering sanitizes active content, and displaying a target never opens it or copies it. Review a paste before sending it to a shell.

### Plugin installation

The local CLI requires ownership of the hub lock or the private package control endpoint and its startup secret. The endpoint has no TCP or paired-device route. Settings uses the same installer through the authenticated hub API. Paired devices can manage packages on a headless hub. A published desktop exposes a read-only workspace inventory to its peers. For API requests, only the desktop transport may inspect archives locally or modify that desktop’s catalog.

ZIP validation bounds compressed and expanded bytes, rejects unexpected files and links, checks the central and local names, checksums and module digests, and never extracts a supplied pathname. Discovery and inspection read metadata without importing plugin code. After approval, a workbench service can run in the hub. A machine service loads only from its session’s verified selection through the private node control channel. The shell fetches native desktop handlers only from its own hub and retains the compiled IPC allowlist.

The packer resolves service assets imported with `?gzip` or `?base64` inside the plugin’s real project directory, regardless of entrypoint depth.

The packer can sign the manifest and its executable digests with Ed25519. Installation and startup verify the signature and all module hashes. The signer fingerprint is a key identifier. Users establish trust by checking it independently. Signed updates must retain the key or use an official rotation verified by the host. They cannot drop the signature. Invalid and incomplete signatures are rejected. Unsigned external packages require separate approval bound to the exact ZIP digest or the reviewed set of digests. The desktop repeats the warning before accepting that approval. Defaults embedded in a build inherit the build’s trust on first use.

Only the plugin directory's HTML pages permit same-origin form submissions for search and filtering. Other site responses keep form submissions disabled.

Only the build selects default installations and supplies their pinned digests. The hub checks the private directory against those pins. Additional folders are discovery inputs. The installer reopens regular files without following ZIP symlinks and rechecks digests and signatures at installation. Changing the selected dependencies invalidates approval. Only a connection able to install on a host can browse or change its plugin sources.

The desktop reviews immutable bytes locally before sending them to the selected hub. A reviewed write checks the destination, catalog and current and pending releases before publication. A changed catalog requires fresh review. The renderer and local utility process obtain modules only from the built-in hub over its desktop connection. A remote workspace cannot supply executable code to a paired desktop. The local catalog must approve the same archive digest.

A hub can already run programs under the account of each machine it reaches. Its [approved plugins](docs/deployment.md#installing-plugins) use the existing local or SSH node connection. Machine services and workers resolve native addons from the verified installation directory and check their declared size and digest. The node accepts only declared actions of the release admitted for that session. It validates the host API range and bounded inventory, verifies transferred bytes before publication and checks the loaded bytes again in the worker. Cache paths separate hubs, IDs and releases. A cached file alone grants no admission.

### Machines, files and downloads

The [packaged core](docs/features/42-typescript-backend.md) checks its embedded host before launch and rechecks cached code on reuse. The parent supplies the build, role and paths over a private pipe. Extension hosts ignore project startup files and runtime injection options. These checks cannot protect against a publisher or account that can replace the core itself. A trusted plugin retains the rights of that account.

Private directories and sockets use modes `0700` and `0600` where supported. A process that can open a terminal core socket can execute commands as its owner. SSH uses the hub's own known-host file. Verify new fingerprints independently: a trusted key affects all later connections to that machine.

Interactive SSH prompts during explicit user-initiated Git remote operations (`POST /api/m/:id/p/git/remote`) run through a per-run `0600` Unix socket (`ga-<8hex>`) inside the machine's `0700` runtime directory, checking OS peer UID and a 24-byte random token (`timingSafeEqual`) on every connection and removing the socket unconditionally when the run ends. `GIT_ASKPASS` is set empty unconditionally so Git never routes HTTPS credential prompts into `SSH_ASKPASS`. Changed or ambiguous SSH host keys and `SSH_ASKPASS_PROMPT=none` notices are refused without prompting; unseen host keys require exact fingerprint confirmation and answer SSH only with literal `yes`. Answers are never stored or logged, and background automatic Git fetch runs strictly non-interactively.

File routes keep hub credentials out of reads, downloads and archives; the same filter covers staged copies of those files. This limits accidental disclosure only, since a paired device can run programs as the account. Uploaded files, archives and build inputs are untrusted.

Editor saves preserve existing file permissions in place. When a file disappears, the editor cannot recover its old permissions. The node recreates it exclusively with mode `0600` subject to the account’s umask and checks the resolved parent directory’s identity before committing.

A native file grant belongs to one authenticated connection and an opened descriptor. The node verifies file identity and the accepted prefix before extending a staged upload. On a lost acknowledgement, clients consult the upload receipt. A running download may finish across a workspace restart. New grants and conditional commits require live business checks. Port relays require the page, target, plugin binding and audited connection. Loss of that authorization closes both ends.

The node verifies the recorded identity of a staged upload before resuming or reclaiming it. [Inspect unverified leftovers](docs/deployment.md#remote-resources) before removing them.

The node and hub verify managed downloads against pinned digests or release signatures, and keep local version history to detect rollback. An update of the Claude Agent SDK, by hand or with `deps.sdkAutoUpdate` (off by default), instead trusts the npm registry the hub is configured with: the tarball must match the digest that registry publishes, and that digest and the entry module's are then pinned for every machine. Outbound artifact fetches on both the hub and machines (`curl`, and GNU `wget` via per-hop `Location` validation; BusyBox `wget` refuses HTTPS downloads) refuse `https://` to `http://` redirect downgrades; hub fetches also strip cross-origin credentials, re-evaluate `NO_PROXY` per hop and fail closed on unsupported proxy schemes. A manual override changes the software or data that may be used: install overrides only from a source you trust. [Offline operation](docs/deployment.md#air-gapped-networks) disables managed network fetches.

[Updates](docs/features/58-updates.md) of the command line and the desktop app are installed or opened only when their SHA-256 matches the release's `SHA256SUMS`. Both come from the same release over HTTPS, so this shows damage, not a compromised release: check the provenance with `gh attestation verify` where that matters.

Each [remote resource](docs/deployment.md#remote-resources) has an owner and an end. Removing a machine cannot retract files already copied to it.

### Terminals and program windows

Before detaching a standalone terminal core, the node checks the private daemon record against the socket device and inode, core ID, version and peer PID. It rechecks the process start identity and signals the peer in the same blocking task, without yielding between them. Missing or inconsistent evidence prevents replacement. The successor must still acquire the core lock and check the socket before starting a replacement.

The hub exposes a subset of terminal methods and checks the addressed terminal. Restoring a layout never executes text stored in it: a restored agent command needs a matching machine-side record. Text matches and timestamps can only suggest a session. Choosing one requires a current candidate list for that process.

Live terminal checkpoints are in-memory data. The holder answers terminal queries without access to a client clipboard. Restoring a checkpoint or replaying missed changes cannot write to the clipboard. The viewer parses saved output in a separate emulator and imports only history rows.

Terminal history capture is opt-in and can record secrets. The private node database and its backups can contain terminal contents. Program windows take input and clipboard changes only from the hub that controls the display. GUI access and GPU isolation are described in the [deployment guide](docs/deployment.md#remote-resources).

### Agents and chats

A coding agent runs with the machine account's rights. Treat prompts, tools, transcripts and output as sensitive. Every paired client can read chats and answer pending requests. Project hooks and MCP servers can execute code when an agent trusts the folder.

The node checks the local caller’s user and process start identity across socket activation and passes its original credentials over the private host connection. The machine plugin selects a private service socket inside its runtime directory. Before forwarding a connection, the node checks the peer user, PID and process start identity against the service the plugin admitted.

Every chat agent runs under a separate Pipe holder. The agent cannot inherit the chat host’s private ownership channel. On owner loss the holder stops the group. Recovery checks the recorded process identity before signalling any survivor. A Pipe holder has no terminal history. Tool calls, protocol input and approval answers are never replayed into a replacement process.

The chat host checks the agent's actual mode and outstanding request before passing an answer on, and masks answers marked secret in its journal. Full mode requires the per-machine `chat.allowFullAccess` switch, checked again on every reply. [Agent modes](docs/features/37-agent-chats.md) belong to the adapters.

### Agent Collaboration

A [collaboration session](docs/features/47-agent-collab.md) belongs to the connection that opened it, and its ID alone cannot impersonate that principal. **An agent can influence a peer running in a more powerful mode** by sending it instructions. Keep agents out of the same collaboration pool if that is unacceptable. The machine's JavaScript runtime starts the chat host and `collab-mcp` without loading configuration or environment files of the directory it starts in, so an untrusted project cannot run code through them.

Browser interaction needs single-use approval even in Full mode. Page extraction removes form values and hidden content, but page text can still contain secrets or hostile instructions. Managed configuration can change how a tool behaves: review each version before publishing.

### Variable vault

The [vault](docs/features/30-variable-vault.md) encrypts each value at rest with AES-256-GCM under an Argon2id passphrase-derived key and starts locked. Pairing alone cannot unlock it. Unlocking with the master passphrase (or a registered biometric/WebAuthn unlock entry within the passphrase window) makes the vault available to paired clients and connected machines until it is locked manually or by the auto-lock timer. Adding an authenticator or changing the passphrase requires the passphrase. A stolen file plus a previously extracted wrapping key may allow offline decryption until the passphrase changes.

While the vault is unlocked, any paired device or process on a connected machine that can reach the machine socket can request variables without per-request approval. Every value release (reveal, export, MCP read/injection, workspace preset injection and saved SSH sign-in secret) is recorded in the vault access log before the value leaves; if logging fails, the release is refused. Locking the vault cuts off in-flight releases across all five paths, including values already decrypted before the lock, by checking the active unlock generation before and after committing the access record; once locked, no secret values are delivered (a record already committed before the lock stays in the log unmodified).

A value inserted into a conversation may reach the model provider. A command receiving an environment variable can send it anywhere. Output masking can miss encoded or split values.

### AI usage

The [usage plugin](docs/features/29-ai-usage.md) reads CLI credentials on the machine. Refreshing a subscription can alter that CLI's sign-in, and some providers use single-use refresh tokens.

### Model pricing

By default the hub’s [pricing plugin](docs/features/57-model-pricing.md) fetches unsigned JSON from exactly `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json` on startup, daily, on retry and on manual refresh. Disabling the plugin or running with `--offline` prevents even DNS lookup. The public HTTPS transport refuses redirects, bounds time and size, and sends no model identifiers, usage or provider credentials. The hub trusts LiteLLM and HTTPS for rate accuracy and freshness. There is no release signature or rollback protection for this metadata. Compromised or stale data can distort estimates and context limits. Both hub and node validate table structure. Only the authenticated hub supplies prices to a node. Artifact verification is unchanged.

### AI providers

A configured endpoint can receive prompts, models, attachments or credentials. Confirm its owner before sending data. A provider key is bound to its endpoint, kept in a private credential file and never follows a redirect elsewhere. HTTP endpoints on local networks lack the transport protection of HTTPS.

### AI Assistant

The [assistant](docs/features/43-ai-assistant.md) is optional. Review what a task sends, including file context, selections and diffs. Prompt separation is best effort against instructions embedded in untrusted text. Model artifacts are verified before activation.

### Plugin registry

Official downloads require a current signed catalog and a signed package authorized by the root chain embedded in the application and extended by the Hub. The Hub rejects root forks, catalog rollback, same-version substitutions and expired metadata for downloads. The reviewed digest binds the exact ZIP. An online release key can sign arbitrary releases until a newer root revokes it. Protect root custody independently of the release workflow.

Online hosts with signed plugins installed or pending fetch `/plugins/roots.json` at startup and every six hours. Browsing the catalog also refreshes trust. A new root can revoke a key, ZIP digest or plugin version independently of catalog availability. The Hub withdraws affected plugins and drops revoked pending updates. Revocation cannot undo earlier actions by trusted code. Offline mode prevents registry requests, so an offline host learns new revocations only on reconnect or through a newer build. Approved code can keep running after metadata expires.

### Database viewer (optional plugin)

Stored passwords are sealed separately from connection details. Private configuration and credential stores (`vault.json`, `hub-wss.json`, `ai-credentials.json`, `databases*.json`, `deps-overrides.json`, `manifest-cache.json`) refuse symlinks (including same-inode swaps) on both probes and writes and tighten loose permissions to `0600` on read. Back up `databases.json`, `databases-credentials.json` and `databases.key` together, and restore them together: without the matching key the hub blocks new connections and configuration changes.

Use a read-only database account for a real write restriction. The viewer's editing controls reduce mistakes and are no boundary. See [database editing](docs/features/50-database-viewer.md).

### Diagnostics

Audit events record identities, actions and outcomes, and omit prompts, credentials and environment values. Logs are bounded and redacted by the shared [redaction rules](spec/redaction.json), a best effort. Review diagnostic files, screenshots and command output before sharing them. Paths and hostnames stay visible.

## Embedded herdr-core

The [legacy terminal core](docs/features/21-terminal-core.md) ships with pinned digests. Offline migration checks private instance locks, socket ownership, peer credentials and executable digests. Keep other programs using the same account away from its socket during migration.

## Desktop layout delegation

The [inspection plugin](docs/reference.md#local-layout-inspection) requires an explicit launch pipe (`--layout-stdio` or `--layout-mcp`) and one native confirmation before serving requests. Once confirmed, the launcher receives all layout inspection capabilities (reads, pane activity, plugin listing and switches, sidebar visibility, frame timing and window screenshots) until the user stops sharing, the launch pipes close (the launcher and any process it handed them to are gone), or the window, workspace, hub or paired device session ends. The launcher cannot confirm a plugin restart or a switch that requires interactive confirmation. Results already delivered remain with the launcher. Screenshot masking may miss credentials in images, embedded views or fast-changing content.

## Isolated development inspection

The [test inspector](docs/reference.md#isolated-development-inspection) and the Playground run isolated from any existing desktop and cannot approve access to one.

## Supported versions

Security fixes go to the latest release and to `main`.

## Reporting a vulnerability

Use **Security › Report a vulnerability** on the repository host or contact the maintainers privately. Include the version (`veldr version`), configuration flags and steps to reproduce. You will get an acknowledgement within a few days.
