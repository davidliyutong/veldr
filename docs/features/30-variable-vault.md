# 30 · Variable vault

## Context

Keep one encrypted store on the hub host. Replicating secrets in shell profiles would expose them to every child process and leave no record of use. [Pairing](08-web-access-and-security.md) gives a device control of the hub but cannot unlock the vault. A program running as the hub account can use local sockets and alter files. The vault relies on the passphrase and registered authenticators for user verification.

## Decisions

### The key and what it seals

Derive the master key with Argon2id. Bound the parameters read from disk to prevent a modified file from weakening derivation or exhausting memory. Start locked and discard the key on lock. Keep the active key non-exportable. A passphrase change invalidates existing authenticators, unlock entries and exemptions because someone with the old passphrase could have added them.

Seal each value independently with AES-256-GCM. Authenticate the format version, name, machine list and injection restriction so moving a ciphertext or widening its scope invalidates it. Seal protection settings under the same key. Keep groups, presets and workspace links visible while locked. Verify the sealed memberships and links before injection or policy changes. An offline edit must never gain legitimacy through a later save.

### Saved SSH sign-in secrets

[SSH sign-in](02-multi-machine-transport.md#saved-sign-in-secrets) shares the vault's key and lock. Bind each secret to the machine, target and kind. The same target can need both a login password and a key passphrase. Preserve unrecognized sealed records on ordinary saves so an older reader does not erase them. The hub can list saved kinds and forget an entry while locked. Saving follows successful interactive sign-in and requires an unlocked vault.

Only the hub's local SSH process may receive a saved answer. Keep it out of API responses, events, MCP tools and exports. Record the release before answering the prompt.

### The gate

Keep vault sessions in memory. Expire them on inactivity, total lifetime, lock or passphrase change. Measure elapsed time by the greater of wall and monotonic time so sleep counts and clock rollback cannot extend access. Slow repeated passphrase failures.

Changes, reveals, approvals and access-log reads require a session. Denial needs none. Require a passphrase session for authenticators, exemptions, verification settings, imports and exports. Recheck the passphrase for operations that could release values later. A biometric session cannot extend its own authority.

With **Verify every Allow**, check fresh authorization for the specific approval, reveal or change that broadens access, including additions to linked workspaces. Verify against current policy under the store's write lock. Copying a value counts as revealing it.

### Authenticators

A proof establishes presence for one purpose using a short-lived nonce. Unlocking a locked vault also requires a key that can unwrap its master key. The passphrase seals the window for authenticator unlock and its idle limit. A settings change can shorten an active window. A longer one needs another passphrase check. A program that can change settings can influence the next window before that check.

Bind WebAuthn to the exact trusted origin and require a credential with PRF support for unwrapping. A client can forge an Origin header. The signed origin distinguishes services on different ports.

For Touch ID and Windows Hello, the shell obtains the purpose from the hub and authenticates the nonce and purpose with a key outside the renderer. A [remote desktop](46-remote-mode.md#desktop-client) derives that key from its Noise handshake. A proof issued on one session cannot transfer to another.

### Requests from machines

The authenticated node connection establishes the machine. The node reads the process chain from the kernel. Treat the program's own claims as display information only. A node can serve [several hubs](39-nodes.md). The first successful response supplies the values.

Require user approval unless the variable lists the machine or an app exemption applies there. An unanswered or abandoned request releases nothing. Removing a machine must clear its entries in allowlists, exemptions and workspace links.

An exemption binds a specific machine to the kernel-reported name of the requesting process's parent. Exclude shells, interpreters and launchers. Another program under that account can assume the same name, so an exemption effectively trusts the machine with every variable while unlocked. Injection restrictions still apply.

### Workspace preset injection

Resolve linked presets at the hub for each new terminal or chat. A layout written by a client cannot authorize injection. Keep the workspace ID on launch even when the vault UI is absent.

Terminal secrets pass through one short-lived, single-use exchange with the node before the shell starts. Keep values out of the terminal core's environment records because herdr-core persists them. A restarted shell cannot inherit that exchange. Chat values stay in host memory and out of logs and journals.

### The file changed on disk

Write the private vault file atomically. Reload external changes while locked. While unlocked, refuse to overwrite an unseen version or load it under the current key. Preserve desktop unlock entries when a headless hub cannot use them.

### Export and import

Recheck the vault passphrase before exporting. Encrypt the file under an independent passphrase because copies can be attacked offline. The hub handles plaintext. Preview and import decrypt separately to avoid retaining values between decisions. Match SSH machines by ID, kind and target. The local machine needs a matching ID and label. Unmatched entries require approval on use.

### The MCP server

A stable launcher selects the local platform's executable even on [shared homes](40-shared-homes.md). Inject-only values can reach `run_with_env` and linked presets. Mask literal secrets in output and end the command's process group with the command or server. A program can still disclose transformed values or escape the group.

## Security

Commit a durable access record before every release, including exports and workspace injection. Record names and outcomes without values. Bound refusals separately so they cannot evict release records.

A listed machine exposes values to its account's programs. Linked presets expose them to children of new sessions. Fresh verification protects release decisions but cannot prevent deletion or interference by a program driving an unlocked page.

WebAuthn PRF output passes through page code. Windows DPAPI protects the shell secret at account scope and Hello can omit the purpose. Replacing an ad hoc signed macOS bundle can replace its enclave helper. Removing an authenticator cannot invalidate an old file copied with its wrapping key. See [vault security](../../SECURITY.md#variable-vault) for the consequences.
