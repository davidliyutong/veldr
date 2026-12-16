# Security

## Threat model

**Pair a device only if you would give its holder a shell on the hub host and every connected machine.** All paired devices, including phones, can run programs, manage machines, change settings and pair other devices. A client that shows fewer controls still has the same access. A program running as the hub's operating system account can also use its local sockets, edit its files and use its SSH connections. Use separate accounts and hubs for people who should have different access.

**Before upgrading to Hub API 2**, revoke any device that should lose access. Pairings survive the upgrade. Old user restrictions, including disabled accounts and view-only grants, have no effect. Update the [hub and clients together](docs/deployment.md#upgrading).

The trust boundary includes the hub host, its operating system account, its machines and its compiled plugins. Other local users, web pages, terminal output, files and the network are outside it. Protect backups like the original data. Revocation ends future access through a device key. It cannot recall copies, invalidate other keys or undo changes already made.

## What the code enforces

### Remote mode and hublink

A hub opens no TCP port by default. Publish it explicitly in [Remote Access](docs/deployment.md#remote-mode-hublink) or with a startup flag. Keep SSH and firewall policy appropriate for the machines you expose.

- The built-in desktop uses private stdio. On Linux and macOS, direct access to the private `client.sock` permits local pairing and device management. A restricted SSH command running `veldr dial` gets only the relay. A pairing made through it still gives full hub access.
- [Noise IK](docs/features/46-remote-mode.md) authenticates the device and pins the hub's static key across SSH, WSS and WebRTC. Only a previously paired key can open a workspace session. The hub takes identity from the transport. Host, Origin, proxy headers, loopback addresses and device names cannot authenticate a peer. HTTP and WebSocket requests also pass Host and Origin checks.
- Concurrent first starts adopt the first complete hub identity. A missing file allows creation. Corrupt identities and symlinks stop startup before key replacement.
- Unknown keys enter a bounded pairing flow. A one-time code travels inside Noise, is stored only as a hash in memory and is rate-limited. The first successful claim binds it to the device key. Check the fingerprint on both screens before approving. A new device name or a familiar hub name proves nothing about the key.
- Revoking a pairing disconnects the device. A phone must demonstrate liveness before replacing its older session because a first Noise message can be replayed. A stale connection cannot take over a replacement's operations.
- Hublink bounds pending input by message count and bytes because even empty messages occupy memory. An overflowing stream closes independently of its peers.
- Hub identity, WSS and Cloud credentials are private files. Desktop device keys use the system credential store through the shell. A phone uses non-extractable WebCrypto keys. Compromise of the device or of the origin serving the phone app can still let an attacker use those keys.

### Cloud and phones

The [Cloud](docs/features/53-mobile-pwa.md) is optional. The hub ships without a Cloud address. Cloud sign-in, leases and signaling never replace the hub's device check. A Cloud QR registration requires proof of possession, explicit fingerprint confirmation and a matching Cloud receipt. After an interrupted registration, check both device lists before trying again.

Leases expire within five minutes. A live connection can outlast its signaling socket, so revocation also closes established WebRTC sessions. Push messages are encrypted for the phone on the hub. The relay sees routing and delivery metadata. Treat the origin serving the PWA as trusted code and keep Cloud administrator credentials and the initial bootstrap secret private.

The phone drops quick approvals on disconnect. Terminal input is neither persisted for replay nor resent on reconnect. A lost answer does not prove that a command failed. Check its effect before repeating it.

### Desktop and web content

The desktop shell serves the installed UI. Sandboxed windows use context isolation. The main process validates senders, origins and payloads before handing out native operations. Native prompts, microphone, clipboard, notifications and downloads have separate operating system or browser controls.

[Browser panes](docs/features/32-browser-and-ports.md) run without the app preload and cannot navigate to the app's origin. Web Apps use distinct profile partitions. A layout describes known objects and cannot create a partition or start a port forward. User-requested forwards listen on loopback and reach machine loopback. Other processes on the desktop host may be able to reach an open forward. [VS Code](docs/features/05-vscode-panes.md) extensions and running a workspace's tools can execute code on the machine.

Treat Markdown, terminal links, output and filenames as untrusted. Rendering sanitizes active content. Clipboard operations and opening external targets are separate from displaying them. Review a paste before sending it to a shell.

### Machines, files and downloads

Private directories and sockets use modes `0700` and `0600` where supported. A process that can open a terminal core socket can execute commands as its owner. SSH uses the hub's own known-host file. Verify new fingerprints independently. A trusted key affects all subsequent connections to that machine.

Generic file routes protect hub credentials, including linked aliases. Local directory downloads refuse a directory containing the protected hub state when it holds secrets. Archive traversal cannot exclude arbitrary copies or hard links elsewhere. Aggregate scans exclude the local state directory. These checks limit accidental disclosure. A paired device can still run programs as the account. Uploaded files, archives and build inputs are untrusted. Confirm replacements and keep a backup when editing shared state.

The node verifies the recorded identity of a staged upload before resuming or reclaiming it. A temporary filename and the account that owns it cannot establish that it still contains the original transfer. [Inspect unverified leftovers](docs/deployment.md#remote-resources) before removing them.

The node and hub verify managed downloads against pinned digests or release signatures. Public metadata reads use bounded requests, validated destinations and checked addresses. The signed dependency manifest and pricing table have distinct verification policies. Preserve local version history for rollback detection. A manual override changes the software or data that may be used. Only install overrides from a source you trust. [Offline operation](docs/deployment.md#air-gapped-networks) disables managed network fetches.

Maintenance tools restrict release and schema downloads to the configured origins and approved release redirects. Limit both transfers and decompression. Checks of staged terminal assets use the local pinned archive so validation does not fetch replacement bytes.

Each [remote resource](docs/deployment.md#remote-resources) has a lifetime. Removing a machine cannot retract files already copied to it. Disabling a plugin releases the work owned by that activation. All compiled plugins run as part of their host. A plugin switch controls availability and does not isolate its code.

### Terminals and program windows

The hub exposes a subset of terminal methods and checks the addressed terminal. Internal chat-host terminals have a reserved name and label. Layout restoration must never execute arbitrary text stored in a layout. A restored agent command needs a matching machine-side record. Passive reads avoid history lines on legacy cores because they can scroll another client's alternate screen.

Terminal history capture is opt-in and can record secrets. The private node database and its backups can contain terminal contents. Replaying history suppresses responses to the program. Program windows send input and clipboard changes only through the hub currently controlling the display. GUI access and optional GPU isolation are described in the [deployment guide](docs/deployment.md#remote-resources).

### Agents and chats

A coding agent runs with the machine account's rights. Treat prompts, tools, transcripts and output as sensitive. Every paired client can read chats and answer pending requests. The chat host checks the agent's actual mode and outstanding request. It masks answers marked secret in the journal. Project hooks and MCP servers can execute code when an agent trusts the folder.

Full mode requires the per-machine `chat.allowFullAccess` switch. The host filters `plan:full` before offering an approval and checks the switch again on reply. A runtime supporting only Full must stop on revocation. Automatic answers to an agent requesting a choice use a single-use option. Details of [agent modes](docs/features/37-agent-chats.md) belong to the adapters.

### Agent Collaboration

A [collaboration session](docs/features/47-agent-collab.md) belongs to its original desktop, device or node connection. A session ID alone cannot impersonate that principal. Workspace membership, tool approvals and agent modes remain distinct. **An agent can influence a peer running in a more powerful mode** by sending it instructions. Keep agents out of the same collaboration pool if that is unacceptable.

Browser interaction needs single-use approval even in Full mode. Page extraction removes form values and hidden content, but page text can still contain secrets or hostile instructions. Managed configuration can change how a tool behaves. Review each version before publishing.

### Variable vault

The [vault](docs/features/30-variable-vault.md) encrypts each value with AES-256-GCM under a passphrase-derived key. Pairing alone cannot unlock it. Unlock sessions expire. Adding an authenticator, changing protections and exporting secrets require the passphrase. With **Verify every Allow**, each release needs proof for the specific action. A remote desktop proof is bound to the Noise session. A stolen file plus a previously extracted wrapping key may allow offline decryption until the passphrase changes.

The machine socket serves the user's processes. When the vault is unlocked, a variable available to a machine without confirmation can reach any program running under that account. A process name is weak evidence of identity. Identical requests on one machine share a prompt and its original deadline. An expired prompt or one whose last caller left cannot authorize a release. Releases require a durable vault log entry.

A value inserted into a conversation may reach the model provider. A command receiving an environment variable can send it anywhere. Output masking can miss encoded or split values.

### AI usage

The [usage plugin](docs/features/29-ai-usage.md) reads CLI credentials on the machine. Refreshing a subscription can alter that CLI's sign-in. Some providers use single-use refresh tokens. One-time reads belong to the original machine connection. Estimates depend on available counts, model identity and the selected price version.

### AI providers

A configured endpoint can receive prompts, models, attachments or credentials. Confirm its owner before sending data. Provider keys are bound to their endpoint and kept in private credential files. Responses are bounded and a request cannot send the key through an arbitrary redirect. HTTP endpoints on local networks lack the transport protection of HTTPS.

### AI Assistant

The [assistant](docs/features/43-ai-assistant.md) is optional. Review what a task sends, including file context, selections and diffs. Prompt separation is best effort against instructions embedded in untrusted text. One-shot subscription agents run in private scratch directories. Audio stays in memory and model artifacts are verified before activation.

### Database viewer (`plugins.databases.enabled`, default off)

Stored passwords are sealed separately from connection details. Creating the first database key requires a filesystem that supports hard links so concurrent writers cannot replace each other's key. Protect the local encryption key and backups together. If the hub cannot read a complete configuration, restore `databases.json`, `databases-credentials.json` and the original `databases.key` from a matching backup. The last complete list may remain visible while new connections and configuration changes are blocked.

Use a read-only database account for a real write restriction. Editing controls, bound query values and concurrency checks reduce mistakes. An interrupted or partially successful batch may require manual reconciliation. See [database editing](docs/features/50-database-viewer.md).

### Diagnostics

Audit events record identities, actions and outcomes. Logs and machine log tails are bounded and redacted. Audit events must omit prompts, credentials and environment values. The shared [redaction rules](spec/redaction.json) are a best effort. Review diagnostic files, screenshots and command output before sharing them. Paths and hostnames may remain visible. Rotate a headless audit log with the operating system's tools.

## Embedded herdr-core

The [legacy terminal core](docs/features/21-terminal-core.md) ships with pinned digests. Offline migration checks private instance locks, socket ownership, peer credentials and executable digests. Keep other programs using the same account away from its socket during migration. Stop if the source is unreadable or changing.

## Desktop layout delegation

A local launcher needs an [explicit launch option and native approval](docs/reference.md#local-layout-inspection). Control of the launch pipe can expose metadata about the selected workspace. Pane activity, plugin details, timings, a single screenshot and one-time changes each require separate consent. The shell binds requests to the approved window, connection and layout revision. A paired target also requires `--layout-paired` and the original encrypted session.

Selecting another workspace, disconnecting, locking, navigating, stopping sharing or reaching expiry invalidates the delegation. Results already delivered remain with the launcher. Screenshot masking may miss credentials in images, embedded views or fast-changing content.

## Isolated development inspection

The [test inspector](docs/reference.md#isolated-development-inspection) runs in an isolated desktop with a fresh home. The synthetic Playground runs in a separate browser context without a hub or desktop bridge. Neither harness can approve access to an existing desktop.

## Supported versions

Security fixes go to the latest release and to `main`.

## Reporting a vulnerability

Use **Security › Report a vulnerability** on the repository host or contact the maintainers privately. Include the version (`veldr version`), configuration flags and steps to reproduce. You will get an acknowledgement within a few days.
