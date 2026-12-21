# 30 · Variable vault

## Context

Keep one encrypted store on the hub host. Replicating secrets in shell profiles would expose them to every child process and leave no record of use. [Pairing](08-web-access-and-security.md) gives a device full control of the hub, and the hub runs under the user's OS account; the vault protects secrets at rest while locked rather than defending against the already-trusted OS account or paired devices. Once unlocked by master passphrase or a registered biometric/WebAuthn unlock entry, the vault is directly usable until locked.

## Decisions

### The key and what it seals

Derive the master key with Argon2id. Bound the parameters read from disk to prevent a modified file from weakening derivation or exhausting memory. Start locked and discard the key on lock. Keep the active key non-exportable. A passphrase change invalidates existing authenticators and unlock entries because someone with the old passphrase could have added them.

Seal each value independently with AES-256-GCM, authenticating the format version and variable name so moving a ciphertext to another variable invalidates it. Existing v3 files whose ciphertexts authenticated legacy `machines` and `injectOnly` fields remain readable by falling back to their legacy additional data on decryption and preserving those legacy metadata fields on untouched entries across saves; editing or rekeying re-seals an entry under the clean format. Seal registered authenticators under the same key. Keep groups, presets and workspace links visible while locked, and verify the sealed `#policy` digest of memberships and links before injection or policy changes so an offline edit never gains legitimacy through a later save.

### Saved SSH sign-in secrets

[SSH sign-in](02-multi-machine-transport.md#saved-sign-in-secrets) shares the vault's key and lock. Bind each secret to the machine, target and kind. The same target can need both a login password and a key passphrase. Preserve unrecognized sealed records on ordinary saves so an older reader does not erase them. The hub can list saved kinds and forget an entry while locked. Saving follows successful interactive sign-in and requires an unlocked vault.

Only the hub's local SSH process may receive a saved answer. Keep it out of API responses, events, MCP tools and exports. Record the release before answering the prompt.

### The lock gate and auto-lock

The vault has no per-page sessions or per-action verification tiering. While unlocked, paired clients can manage variables, groups, presets, workspace links, export/import, reveal values and read the access log directly; while locked, operations requiring the key return `vault_locked`. Adding an authenticator still requires the master passphrase because wrapping the master key requires deriving an extractable copy; changing the passphrase requires the current passphrase.

Measure idle auto-lock time by the greater of wall and monotonic time so sleep counts and clock rollback cannot extend an unlock. Slow repeated passphrase failures with exponential backoff.

Track a monotonic unlock generation that advances only on unlock and lock transitions so locking cuts off in-flight releases across all five release paths (MCP `get`/`env`, reveal, export, workspace preset injection and saved SSH sign-in secrets), even when values were already decrypted or the vault is unlocked again before delivery. Check the generation before writing the access record (recording `vault_locked` on mismatch instead of releasing) and again after writing the record before delivering values (leaving the committed record unmodified if the lock happened during logging).

### Authenticators (unlock-only)

Registered authenticators (Touch ID / Windows Hello in the desktop app, WebAuthn credentials with PRF in browsers) unlock a locked vault without re-entering the passphrase, using a short-lived nonce and a key that unwraps the master key. The passphrase seals the unlock window (`vault.passphraseDays`) and its idle auto-lock limit. A settings change can shorten an active window; a longer one takes effect on the next passphrase unlock.

Bind WebAuthn to the exact trusted origin and require a credential with PRF support for unwrapping. The signed origin distinguishes services on different ports.

For Touch ID and Windows Hello, the shell obtains the unlock entries or registration challenge from the hub and authenticates the nonce and relay with a key outside the renderer. A [remote desktop](46-remote-mode.md#desktop-client) derives that key from its Noise handshake so a relay issued on one session cannot transfer to another.

### Requests from machines

The authenticated node connection establishes the machine. The node reads the process chain from the kernel; treat the program's own claims as display information only. A node can serve [several hubs](39-nodes.md), and the first successful response supplies the values.

While the vault is unlocked, `list` returns variable names and descriptions, and `get`/`env` return values directly after committing the durable access log entry; while locked, `list` still succeeds and `get`/`env` refuse with `vault_locked`. Removing a machine clears its workspace links and saved SSH sign-in secrets (even while locked).

### Workspace preset injection

Resolve linked presets at the hub for each new terminal or chat. A layout written by a client cannot authorize injection. Keep the workspace ID on launch even when the vault UI is absent.

Terminal secrets pass through one short-lived, single-use exchange with the node before the shell starts. Keep values out of the terminal core's environment records because herdr-core persists them. A restarted shell cannot inherit that exchange. Chat values stay in host memory and out of logs and journals.

### The file changed on disk

Write the private vault file atomically (`0600`), and open, probe and replace it without following symlinks while tightening loose permissions on read. Reload external changes while locked. While unlocked, refuse to overwrite an unseen version or load it under the current key. Preserve desktop unlock entries when a headless hub cannot use them.

### Export and import

Encrypt export files under an independent passphrase because copies can be attacked offline. The hub handles plaintext; preview and import decrypt separately to avoid retaining values between decisions. Legacy `export-v1` files containing `machines` or `injectOnly` fields remain importable (those fields are ignored).

### The MCP server

A stable launcher selects the local platform's executable even on [shared homes](40-shared-homes.md). `get_variable` returns values to the agent's conversation; `run_with_env` injects them into a command's environment, masks literal secrets in output, and ends the command's process group with the command or server. A program can still disclose transformed values or escape the group.

## Security

Commit a durable access record before every release, including reveals, exports, MCP reads, workspace injection and saved SSH sign-in secrets, failing closed (`log_failed`) if recording fails and withholding values whenever the unlock generation changed before or during recording. Record names and outcomes without values, and bound refusals separately so they cannot evict release records.

While unlocked, variables are readable by paired devices and connected machines; lock the vault (or set `vault.autoLock`) when not in use. Linked presets expose values to children of new workspace sessions.

WebAuthn PRF output passes through page code. Windows DPAPI protects the shell secret at account scope and Hello can omit the purpose. Replacing an ad hoc signed macOS bundle can replace its enclave helper. Removing an authenticator cannot invalidate an old file copied with its wrapping key. See [vault security](../../SECURITY.md#variable-vault) for the consequences.
