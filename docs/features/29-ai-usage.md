# 29 · AI usage

## Context

A subscription can span machines. Each CLI owns its sign-in and may rewrite credentials, logs or databases during a read. The hub combines provider limits with estimates of what the recorded activity would cost at API rates. The [threat model](../../SECURITY.md#ai-usage) treats those files as untrusted.

## Decisions

### Credentials stay on their machines, read only

The machine can query a provider without copying secrets to the hub. Account and renewal requests have separate fixed destinations and follow no redirects. Tokens stay out of replies, logs and errors. Browser cookies and command hooks would expand the secrets or code the reader needs to trust.

Every CLI the plugin runs runs in a private temporary directory where `open` and `xdg-open` fail, first on its `PATH` and named by `BROWSER`. A signed-out CLI therefore cannot start a sign-in in the browser during a poll; the read fails instead.

Refreshing a CLI's credentials can race the CLI and sign it out. Kimi Code is the exception because its access token expires quickly and it renews only while running. With `usage.kimiRefresh`, the machine waits for Kimi's own lock and writes the replacement atomically. Once sent, a renewal must finish even if the poll is cancelled because the refresh token is single-use. The machine implements the lock protocol directly to avoid process-wide filesystem patches and signal handlers.

### Antigravity read only from a running app or IDE

The app and IDE expose read-only status. The CLI's language server keeps its CSRF token in child environments. Running `agy usage --json`, the report Google documents for scripts, can renew or switch the sign-in shared by every CLI session. Unattended polls therefore leave the numbers stale. The report names no account, so the account agy's log last signed in as decides, before agy runs, whether another machine already reads it.

With local Antigravity state and no running language server, a user can authorize one CLI read or enable `usage.antigravityCli` for manual refreshes and visible panels. One-time consent belongs to the original caller and connection. Revocation, reconnection, machine removal or plugin retirement cancels queued consent permanently.

### Grok asked through its own CLI once its token ends

Grok's access token lasts six hours and the CLI renews it only while running. Renewing it here would spend the single-use refresh token under a lock and sign-in proof the CLI owns. An ended token is never sent. On a manual refresh or while the panel is visible, the machine instead runs `grok agent stdio` and asks the CLI's own `x.ai/billing` over ACP. The CLI renews its sign-in as it starts and answers the credits and plan. Over ACP the CLI signs in only when its client asks, so no browser opens; `grok models` was rejected because it may start a sign-in. A run that gives no billing is not repeated for 30 minutes while `auth.json` is unchanged, unless the user refreshes.

The billing answer is proto3 JSON, which omits zero values. As Grok's CLI reads it, a current period without a percentage means nothing was used yet. The on-demand ratio is not a share of the plan's pool.

### Each account asked once

Repeated queries consume provider rate limits for the same slow-changing numbers. The hub deduplicates accounts across machines and keeps all locations. Machines are asked concurrently and cannot see each other's answers, so an account the hub already knows on several machines is read on one of them, the first without an issue with it; the others skip it. A machine where it failed hands it to the next on the following poll. A failed read preserves the last good observation and its age. Hubs sharing a [node](39-nodes.md) can reuse an answer unless a manual refresh forces another.

[Offline mode](09-air-gapped-installs.md) stops subscription and public status polls before credential access. Local logs remain available. Public status needs no credentials. Only the latest valid poll for enabled providers may replace an observation.

### Cost of the logs

A rotated or rewritten file can preserve length and modification time. Scans, session estimates and quota reads must agree on file changes. Each data source selects an explicit validation policy (`backend/machine/agents/version.ts`): append-only JSONL logs verify an exact SHA-256 of the consumed prefix up to 16 MiB and, above that bound, combine file identity (catching atomic rewrites such as `/compact`), non-growth `ctime` invalidation (catching same-size in-place edits at any offset), and multi-anchor head, interior and tail windows before resuming (an in-place edit strictly between anchor windows combined with a simultaneous append on the same inode requires clearing the usage cache to force a full recompute); mutable companion metadata (Kimi's `state.json`) uses a full-content digest; SQLite databases combine stat identity with read-only header, WAL active-frame and SHM index fingerprints without creating files or taking locks, and always re-read whole because OpenCode edits existing steps. Subscription windows can start between days, which requires finer-grained recent spend.

Pi can route the same model to different providers. Count only the recorded total on each assistant entry. Zero is valid and a missing total is unknown. OpenCode records subscription steps as free, so prefer the serving provider's API rate and fall back to recorded cost.

Antigravity can append a thinking level to a model ID. Keep the full ID for model selection. For cost estimates, remove a declared effort suffix. Hydrogen subagents also report `gemini-4-hydrogen-tiered-<effort>`. Estimate those calls at the Hydrogen rate only when the complete effort is recognized. Other variants retain their own identifiers. Generation records and legacy sessions that omit the declaration use the CLI’s [captured options](../../spec/vectors/chat/acp/agy/02-session-new.jsonl).

The [Model pricing plugin](57-model-pricing.md) supplies the current LiteLLM snapshot and custom rates. Usage and chat share each machine’s saved charges. A new rate can fill missing charges but leaves known ones intact. Disabling pricing stops new estimates and removes table-supplied context capacity. Offline mode hides all charges.

### Other programs' databases

OpenCode and Antigravity must remain writable while usage reads them. A bounded SQLite worker checks ownership and file type for the database and sidecars, refuses links and reads only required columns. Without a write-ahead log the database is immutable for the read. Otherwise the reader takes a snapshot or reports contention immediately. This avoids depending on external CLIs or maintaining a separate SQLite parser.

OpenCode 2.x moved its messages from `message` to `session_message` and `session_v2`, and machines upgrade one at a time, so the reader accepts both layouts. A database with neither reports `unsupported` rather than `unreadable`: the spend page then says the program changed its format instead of suggesting a permission or file problem.

### Alerts decided by the hub

The hub persists each alert per window period. Independent pages would race, repeat alerts on jitter and forget them on reload.

### The status bar's items

Click opens the panel. The [hover card](52-ui-components.md#overlays) keeps details available without taking over that shortcut.

### The panel shows the numbers

Service tiles keep quota summaries visible as accounts grow. The panel and status bar compare matching cycles and count shared logs once. Subscription fees cannot establish the API value of a cycle.

## Invariants

- The hub keeps history for disabled or offline machines. Removal invalidates outstanding scans and cache loads even if the ID is reused. Machine validators belong to the reporting agent.
- Session IDs and process IDs are local to a connection. Price negotiation, retries and log reads must stay on it. Reconnection warrants a fresh snapshot and session lookup because the replacement node may support more.
- Retiring the plugin cancels reads and clears reports, session estimates and diagnostic counts together. Late replies and notifications belong to the old activation.
- Each scan uses immutable prices. Changes invalidate reports and session views so the next read can fill unknown charges. A disconnected machine retains the charges it reported before disconnection.
