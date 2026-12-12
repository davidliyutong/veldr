# 29 · AI usage

Shows together the rate-limit windows, credits and balances of every subscription the machines' coding agent CLIs are signed in to, with their pace and alerts, and what the CLIs' logs cost at API prices.

## Context

Each CLI shows its own numbers on its own machine, often for one account signed in on several machines. Their credentials are the CLIs' own files (or the macOS keychain), which the CLIs renew and rewrite themselves; their logs and databases (OpenCode's, Antigravity's) are other programs' files, possibly damaged or crafted. [SECURITY.md](../../SECURITY.md)'s AI usage rows are the threat model.

## Decisions

### Credentials stay on their machines, read only

- The machine side reads a CLI's credentials at each poll and sends them only to that provider's fixed host (`machine/env.ts`), following no redirect; its replies carry numbers, never a token. Rejected: copying credentials to the hub, which would move tokens off their machines when the machine side already runs where the CLIs do.
- Other CLIs' tokens are never refreshed and their files never written: a refresh races the CLI and can sign it out. Also rejected: browser cookies (another program's secrets) and hooks that run commands; a provider that needs a browser session has no data source.
- Kimi Code is the exception. Its access token lasts about 15 minutes, Kimi Code renews it only while it runs, and its refresh token is good once, so a renewal that kept the new tokens to itself would sign Kimi Code out. With `usage.kimiRefresh` the machine renews as Kimi Code does and writes the tokens back in its format, atomically, under Kimi Code's own lock: proper-lockfile's protocol spoken directly, since the library patches `fs` and installs signal handlers in the node that imports it. A held lock is waited for, never broken. A sent refresh's answer is awaited even after the hub stopped waiting, since the old token is spent.

### Antigravity read only from a running app or IDE

Its language server answers `GetUserStatus` and changes nothing. An agy CLI session's own language server is not asked: its CSRF token is only in the environment of agy's children.

`agy -p /usage` is not a reader: every run loads the one sign-in all agy processes share, renews it and writes it back, and when it cannot confirm it opens Google's sign-in in the browser; either can switch the account every agy session uses. So agy runs only when the user asked for it: with `usage.antigravityCli` on (off by default), on a manual refresh or while the panel is open; or once on one machine through **Read with agy Once…**, whose confirmation says what agy does to the sign-in. It never runs from an unattended poll, while an Antigravity language server runs, or where no local Antigravity state exists (in a fresh home it would start a sign-in). The accepted cost: a machine where only the agy CLI runs shows no fresh numbers otherwise, which the panel states as a fact rather than an error.

### Each account asked once

The hub passes the accounts already read to the next machines (`skip`), so an account signed in on several machines is asked once per poll and lists every machine it was seen on; hubs sharing a node get one answer unless a manual refresh forces another ([39](39-nodes.md)). Rejected: asking every machine for every account, against the providers' rate limits, for numbers that change slowly. Per account the best answer wins, and an answer without numbers keeps the last good ones.

### Cost of the logs

- Prices come from one table in the repository, `spec/pricing/pricing.json`, which the machine side and the hub both import; nothing fetches prices at run time. Each release compares it with LiteLLM's table (`backend/scripts/pricecheck.ts`, [RELEASING.md](../../RELEASING.md)); `usage.prices` holds the user's own.
- OpenCode records subscription use as free, so its steps are priced at the API price of the provider that served them, else at OpenCode's recorded cost.
- An OpenCode database is read whole when it changed: a step's tokens are written into an existing row, so reading only the rows added since the last read was rejected. Logs are cached per file in the machine's database ([38](38-sqlite-state.md)) so a scan never starts over.
- The spend is also kept by quarter of an hour, since a subscription window starts at any minute.

### Other programs' databases

OpenCode's and Antigravity's databases are read with the runtime's SQLite, read-only, only the needed columns, in a worker that is ended when a batch takes too long (`machine/databases.ts`). The database and its `-wal`, `-shm` and `-journal` names must be the user's regular files, not links. Without a write-ahead log the database is opened `immutable`; with one it is read as a snapshot that never holds the writer up; a locked one is `busy` without waiting. Rejected: `sqlite3` or `opencode db` (often missing, or a large runtime taking the database's locks) and a reader of our own (new code to fuzz).

### Alerts decided by the hub

The hub fires the threshold, pace and reset alerts after a poll, each at most once per period of its window, recorded with the history so a restart does not repeat it (`alerts.ts`). Rejected: each page deciding from its snapshots, which raced, fired again on jitter and forgot on reload.

### The status bar's items

The usage item and the session item keep their click, which shows the panel (the session's service in it); what they say in full is in the kit's hover card ([52](52-ui-components.md#overlays)): the resting pointer shows it, a press in it or Alt+↓ on the item pins it, and Pin as Panel shows the panel. Rejected: a click that pins the card, which would take from the item the way most reach the panel.

### The panel shows the numbers

- The overview and each service are tiles at the top of the panel, which has no tab row in its header: a service's mark, its name and a bar in its color of what is left of its tightest window, so every subscription's state is seen at a glance. The tiles flow in a grid of as many columns as the panel's width holds and add a row as services come. They are the panel's tab list: the arrows move between them (↑ and ↓ by row) and the wheel steps through them. Rejected: text tabs in the header, which crowded one line once a few subscriptions were signed in, folded services into "⋯" and showed nothing of what was left.
- How often the hub reads (`usage.refresh`) and DeepSeek's API key are set in the plugin's page of Settings, the key on DeepSeek's own page there: they are set once, and a form among the numbers was mistaken for part of them. The panel links to the key's page.
- Before the first numbers come, placeholder rows hold their place rather than a blank or a spinner, so the content does not jump in.
- Refresh is the header's; it and Open Usage Settings are also the menu of the panel's space.
- A card's head (the spend's) is one line: its title is cut first, then its switches (spend or tokens, the days) fold into "⋯", where the chosen one is checked. Rejected: the switches going under the title in a narrow panel, which moved the chart under them as the panel was resized.

## Invariants

- A token reaches only its provider's fixed host, never through a redirect, and never appears in a reply, log or error.
- The only credential written is Kimi Code's, in place and under its lock.
- No unattended poll runs a program that renews or switches a sign-in.
- Other programs' databases are read by bounded read-only code that never holds their writer or the node's thread.
- A cost report's ETag carries a token of the machine agent's own, so one agent's report never answers another's `ifNoneMatch` (`machine/scan.ts`).
