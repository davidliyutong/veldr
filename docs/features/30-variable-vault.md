# 30 · Variable vault

One encrypted store of named variables on the hub host, which coding agents on any machine read through an MCP server, or use in a command without seeing them, as the user decides.

## Context

Coding agents on every machine need the same API keys and tokens. Copying them into each machine's shell profile spreads secrets in clear text, keeps them in every process's environment and records nothing. The hub already reaches every machine and has a UI the user watches. Any program on the hub host can call the hub's API, so only the passphrase and the user's biometrics tell the user from a program.

## Decisions

### One store on the hub host

`vault.json` beside the settings file, 0600, written atomically. Rejected: a vault or keychain on each machine (secrets copied to every host; headless Linux has no keychain), an MCP server over HTTP from the hub (machines would need a port reaching the hub), and injecting the vault into every terminal (every program would get every secret). Non-goals: protecting against the user's own programs on an allowed machine, a program driving the unlocked page or reading the hub's memory, offline guessing of a weak passphrase, and configuring the CLIs (the panel shows how).

### The key and what it seals

- The key is Argon2id of the passphrase, with its parameters in the file but refused outside fixed bounds, so an edited file can neither weaken the derivation nor exhaust memory. The vault is locked after every start; a lock forgets the key; unlocked, the key is a non-exportable WebCrypto key. Rejected: the master key in the system keychain (any program of the user reads it without a prompt), keeping the key while locked, and locked memory (mlock needs a core dump limit that everything the hub starts inherits).
- Each value is sealed on its own with AES-256-GCM, the additional data binding the file version, the name, the machines and the inject-only flag (`adOf`), so a ciphertext moved to another entry, or machines widened or the flag dropped in the file, does not open.
- What guards the vault (authenticators, exemptions, Verify every Allow, the passphrase's window) is sealed under the key, never in settings, which change without the gate. Groups, presets and workspace links are in the clear so a locked vault lists them, and sealed again as `#policy`, which injection and every policy write verify first, failing closed: an offline edit can neither inject values nor be blessed by a later save. Rejected: workspace links in the machine's layout document, which any client of the machine writes.
- A file of another version is never converted, since no request could show that the user chose the new passphrase.
- A new passphrase ends every authenticator, unlock entry and exemption: whoever knew the old one may have added theirs.
- A removed machine leaves every list, exemption and workspace link, so a machine added later under the same id asks again.

### Saved ssh sign-in secrets

The machines feature keeps here the ssh password and key passphrase a user asked to remember, one of each kind per machine ([02](02-multi-machine-transport.md#saved-sign-in-secrets)), so it has the same key, lock and file as every other secret rather than a store of its own. The machine, its target and the kind are in the clear, so a locked vault can say one is saved and forget it; the secret is sealed with additional data binding the machine and the target, so moved in the file it does not open. The hub uses one only to answer ssh on its own host, while unlocked, and gives it to ssh only once that release is in the access log. No route, `/ws` message, MCP tool or export carries one, and no machine can ask for it. Saving needs no vault session (it follows a sign-in the user just typed): a program on the hub host can at most have a secret it already knows saved, or one forgotten.

### The gate

- Changes, reveals, allowing a request and reading the access log need a vault session, which a page opens with the passphrase, an authenticator's proof or an unlock, held in memory only and ended by idle time, a total time, a lock or a passphrase change. Denying needs nothing.
- What guards the vault (authenticators, exemptions, Verify every Allow, imports, exports) needs a session the passphrase opened, and what would let a value out later also needs the passphrase in its own request, since a program driving the page has its session: biometrics never extend themselves.
- **Verify every Allow** makes each allow, reveal, widening of readers and addition to a linked workspace take a proof made for that action, checked inside the store's write lock.
- Wrong passphrases make each next try wait longer. Time limits count by the wall or the monotonic clock, whichever says longer (`gate.ts`), so sleep counts and a clock set back lengthens nothing.
- `vault.autoLock` changes without the gate, so a change only shortens the current unlock; an authenticator's unlock gets at most the window sealed with the passphrase.

### Authenticators

An authenticator gives a **proof** (the user is there: a session or one answer, no key) or an **unlock** (the master key back from an unlock entry, wrapped under a key-encryption key only the authenticator gives again).

- A proof answers a nonce the hub issued for one purpose, good once and briefly.
- A WebAuthn credential counts only for an origin the hub vouches for (`trustedOrigin`, `backend/kernel/http/guard.ts`) and must have PRF: a proof holds no key, so without PRF the hub would have to keep one. Rejected: checking credentials by host name and the request's `Origin` (`localhost` is every port, and a program writes its `Origin`); only the signed origin cannot be forged.
- The desktop app's Touch ID or Windows Hello: the shell asks the hub what a nonce is for, shows that in the system prompt and signs nonce and purpose with a `verifyKey` that never leaves its main process (`desktop/src/verify.ts`). In remote mode ([46](46-remote-mode.md)) both sides derive a per-session `verifyKey` from the Noise IK handshake hash and nonces are bound to that session. Rejected: the prompt's answer or text from the page (any script would report yes, or show one request and approve another) and Electron's Touch ID API (it gives no secret to wrap the key under).
- The passphrase's window (`vault.passphraseDays`) is sealed under the key, so a program that writes the file can only put an older window back; outside it, biometrics do not unlock. Unlock entries hold the master key, not the passphrase: the alternative of typing the passphrase after every lock makes users turn the lock off.

### Exempt apps

An exemption names an app and a machine (never `*`): while unlocked, that app's requests there read every variable without asking. The app is the kernel's name of the parent of the process connected to `vault.sock`, never what the request says, and may not be a shell, interpreter or launcher. Any program of the user there can take the name, so an exemption is as wide as listing the machine in every variable while unlocked; the settings page says so.

### Requests from machines

The machine is the ssh session's and the process chain is the node's reading of the kernel; the request's own claims are only shown. For a variable that does not list the machine every page prompts, and no answer or the requester leaving denies. Every node asks each hub it serves and the first grant answers ([39](39-nodes.md)). Inject-only variables go only to `run_with_env` and linked presets, which keeps them out of the conversation by accident, not against a command written to print them.

### Workspace preset injection

New terminals and chats of a workspace linked to presets start with their variables while the vault is unlocked, resolved through the verified `#policy` and recorded before values leave. A terminal's values are staged in memory on the node, single-use and short-lived, and the terminal's program is the `term-env` trampoline, which takes them over `<run>/env.sock` and execs the shell (`backend/machine/termenv.ts`): the values never enter `terminal.run`'s environment, the terminal core's records or a kept terminal's restart. A chat's go in the chat request and stay in the chat host's memory, never in `chat.db` or logs.

In the web UI, the vault plugin owns its workspace preset picker, sidebar indicator, and launch/injection warnings through the plugin host's workspace contribution points (`workspaceDialogSections`, `workspaceIndicator`) and `WorkspaceEnvService` rather than core dialogs or stores, so disabling or suspending the plugin tears down its workspace UI and indicators cleanly while `terminal.run` and chat creation still pass the workspace id for hub-authoritative resolution.

### The file changed on disk

The hub watches `vault.json`. While locked it takes a changed file at once. While unlocked it never loads one under the active key: a write over a file that changed since the store read it is refused (`409 vault_changed`) and nothing is written over it. A hub without the desktop shell cannot use the desktop app's unlock entries in the shared file and never removes them.

### Export and import

An export file is sealed under Argon2id of a passphrase of its own, at least 12 characters since it is attacked offline; the hub seals and opens it, the page holds only ciphertext. Import sends file and passphrase twice, for a preview and with a choice per name, so no decrypted value waits in memory between them. Machines map by id only to a machine of the same kind and target, never by label alone. The export's choice of the chosen or all is a segmented control (two choices that stay two) and the file is chosen with the kit's file field, not the browser's, whose look and words are its own.

### The panel

- The tabs (Variables, Presets, Access log, Connect) are named in the panel's header, the counted ones with their counts: names hidden behind icons left users unsure what pressing one would do. They are the kit's views ([52](52-ui-components.md#panels)): any can show in a section of its own beside the tab shown, with its own New, Select and filter; the gate's items stay the panel's "⋯".
- The gate is one thin bar under the header: unlocked here with Lock, or locked with the passphrase, Unlock and biometrics on one line. A card taking the top of the panel in either state pushed the variables out of sight. Creating the passphrase stays a card (the vault does nothing before it), and changing it opens one below the bar; changing it, requiring the passphrase next time and the vault's settings are in the panel's "⋯", rare enough not to crowd the bar.
- Groups filter the variables from a dropdown in the header's third row, not a row of pills, since groups grow and pills wrapped; with every group shown the list is one list in the groups' order, each row naming its group, so Select All, a Shift range and a Delete act on one set. Collapsible group sections were dropped with the pills: a section header in the list would be a row the selection has to skip.
- Choosing several variables is the kit's selection (52): ⌘/Ctrl and Shift clicks, or the header's Select, whose bar holds Select All with its name, the count and what acts on the chosen. A lone check box above the list, there even with nothing chosen, was what users could not read.
- A variable's row has a menu (Copy Value, Show Value, Edit, Rename, Move to Group, Who May Read, Delete) and the empty space one (New Variable, New Group, Import, Export). Copy Value asks first and is logged as a reveal, the value going to the clipboard without being shown.
- A group's name, moving variables to a group and who may read them are small forms anchored where they were asked for (a popover): they destroy nothing and have few fields. A variable's editor, a preset's, linking a preset to workspaces (a checklist in the selection mode) and import and export stay dialogs: many fields, or a passphrase.
- Deleting variables cannot be undone, so it asks once, naming them (52's third tier).

### The MCP server

Agents' configurations name `<data dir>/bin/<slug>-mcp`, a script running the link of the host's platform, so the path survives updates and shared homes ([40](40-shared-homes.md); `backend/features/vault/machine/link.ts`). `run_with_env`'s command runs in a process group killed with the command or the server, SIGKILL included (`machine/run.ts`).

## Invariants

- No value leaves without its record in the access log (names, result, process chain, never a value), committed durably first; a record that cannot be written stops the release. Releases are bounded apart from refusals, so refusals never push a release out.
- A value leaves only for a machine the variable lists, an exempt app there, a new panel of a linked workspace, or with the user's approval; allowing, revealing and changing need the passphrase or the user's biometrics.
- A locked vault gives out and changes nothing.
- Nothing sealed opens after being moved, widened or downgraded in the file (`adOf`, `#policy`).
- The vault's file is never written over a version the hub did not read.

## Security

[SECURITY.md](../../SECURITY.md)'s vault rows are the threat model and list the residual risks. Accepted for the sake of the log: a variable that lists machines is open to any program there, and a linked preset's variables to the workspace's new panels and their children. Programs on the hub host can run commands on every machine, so only variables that ask every time and are in no linked preset are kept from them; the panel says so. Those that shape the design:

- A key-encryption key obtained once, with any copy of the file, gives the master key offline until the passphrase changes; removing an authenticator or Require Passphrase does not revoke against a program that kept an older file.
- `vault.passphraseDays` and `vault.autoLock` can be raised by a program on the hub host before the user next types the passphrase, which seals them into the window.
- A PRF output passes through the page's script; on Windows DPAPI gives the shell's secret to any program of the user and Hello's dialog names no purpose; a program that can rewrite an ad hoc signed app bundle can replace the enclave helper.
- With Verify every Allow, a program driving the unlocked page gets no value out, but can still make changes that release nothing (edits, deletions, fewer readers, a lock). Availability is not defended.
- `run_with_env` replaces each value in the output with `***`, which prevents accidents, not deliberate disclosure; a program that leaves the command's process group escapes its end.
