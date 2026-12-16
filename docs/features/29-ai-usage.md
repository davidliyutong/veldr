# 29 · AI usage

## Context

A subscription can span machines. Each CLI owns its sign-in and may rewrite credentials, logs or databases during a read. The hub combines provider limits with estimates of what the recorded activity would cost at API rates. The [threat model](../../SECURITY.md#ai-usage) treats those files as untrusted.

## Decisions

### Credentials stay on their machines, read only

The machine can query a provider without copying secrets to the hub. Account and renewal requests have separate fixed destinations and follow no redirects. Tokens stay out of replies, logs and errors. Browser cookies and command hooks would expand the secrets or code the reader needs to trust.

Refreshing a CLI's credentials can race the CLI and sign it out. Kimi Code is the exception because its access token expires quickly and it renews only while running. With `usage.kimiRefresh`, the machine waits for Kimi's own lock and writes the replacement atomically. Once sent, a renewal must finish even if the poll is cancelled because the refresh token is single-use. The machine implements the lock protocol directly to avoid process-wide filesystem patches and signal handlers.

### Antigravity read only from a running app or IDE

The app and IDE expose read-only status. The CLI's language server keeps its CSRF token in child environments. Running `agy -p /usage` can renew or switch the sign-in shared by every CLI session and may open a browser. Unattended polls therefore leave the numbers stale.

With local Antigravity state and no running language server, a user can authorize one CLI read or enable `usage.antigravityCli` for manual refreshes and visible panels. One-time consent belongs to the original caller and connection. Revocation, reconnection, machine removal or plugin retirement cancels queued consent permanently.

### Each account asked once

Repeated queries consume provider rate limits for the same slow-changing numbers. The hub deduplicates accounts across machines and keeps all locations. A failed read preserves the last good observation and its age. Hubs sharing a [node](39-nodes.md) can reuse an answer unless a manual refresh forces another.

[Offline mode](09-air-gapped-installs.md) stops subscription and public status polls before credential access. Local logs remain available. Public status needs no credentials. Only the latest valid poll for enabled providers may replace an observation.

### Cost of the logs

A rotated file can preserve length and modification time. Scans, session estimates and quota reads must agree on file changes. A matching tail allows incremental reads but cannot prove an earlier part of a log was never rewritten. OpenCode edits existing steps, so a change to the database or its write-ahead log needs a full read. Subscription windows can start between days, which requires finer-grained recent spend.

Pi can route the same model to different providers. Count only the recorded total on each assistant entry. Zero is valid and a missing total is unknown. OpenCode records subscription steps as free, so prefer the serving provider's API rate and fall back to recorded cost.

A shared prefix alone cannot establish an official rate. Bundled and signed tables cover exact identifiers, dated releases and recognized rate aliases. User overrides deliberately use the longest matching prefix. A recorded cost or override can resolve an ambiguous prefix. Daily totals retain pricing evidence because a single row can combine sources.

### Price review and selection

[Release comparisons](../../RELEASING.md) supply evidence for human review. A rejection applies to a specific finding and baseline until expiry. Collection health is independent of outstanding findings because a missing source or incomplete comparison can also yield an empty report.

Verify a release-signed price table and detached signature in **Settings › Dependencies**. Selection binds to the reviewed publication even across concurrent imports. A rate alias belongs to its provider’s signed price table. It may name one rate only and cannot establish a context window. An exact dated price wins. Families whose snapshots changed rates can require an explicit price for each release. Provider support and calculation rules ship with the program.

A signature alone cannot prevent rollback. The hub retains the selected digest and highest accepted sequence and digest separately from the documents, including after a return to bundled prices. A bad candidate leaves active rates intact. A damaged selection falls back to bundled rates. A late network response cannot supersede a newer check or manual decision.

### Other programs' databases

OpenCode and Antigravity must remain writable while usage reads them. A bounded SQLite worker checks ownership and file type for the database and sidecars, refuses links and reads only required columns. Without a write-ahead log the database is immutable for the read. Otherwise the reader takes a snapshot or reports contention immediately. This avoids depending on external CLIs or maintaining a separate SQLite parser.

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
- Each scan uses immutable prices. The machine identifies its own table and rules. Changes to rates or local overrides invalidate visible estimates even before the first poll. Where repricing requires missing prompt-level detail, retain activity counts and withhold estimates until a fresh scan.
