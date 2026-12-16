# 48 · Agent browser extraction and CDP automation

## Context

A [collaborating agent](47-agent-collab.md) can reach a [browser pane](45-web-apps.md) on an attached desktop. A page controls its own JavaScript environment and can tamper with a reader running there. An agent with unrestricted debugger access could read credentials, manipulate unrelated tabs or interfere with the user.

## Decisions

### Selecting a browser

The built-in hub reaches its desktop over stdio. A paired desktop can offer control over [hublink](46-remote-mode.md) when supported. Route only to views of windows belonging to that hub. Refuse an ambiguous choice between different owners. A regular pane's view ID combines machine and pane IDs. Knowing the ID cannot establish ownership.

[Layout inspection](08-web-access-and-security.md#local-layout-delegation) covers the approved main window. It cannot read or drive a browser page. Browser control likewise gives no access to the containing layout.

### Reading a page

Run a fixed, read-only extractor in an isolated world. Use an isolated DevTools world where Electron lacks the call. Exclude form values, hidden content, cookies and storage. Sanitize and bound the result again in the shell. Visible text can still contain secrets or hostile instructions.

### Acting on a page

Accept structured operations only. Keep agent-supplied JavaScript out of the page. Restrict targets to tracked HTTP or HTTPS views outside app and hub origins. Navigation cannot authorize a [port forward](32-browser-and-ports.md).

Check browser availability before prompting. Each `browser_act` requires the browser owner's single-use approval bound to the agent session, workspace, view and action. A snapshot approval cannot authorize a click. This holds even for a [Full-mode agent](37-agent-chats.md#what-an-agent-may-do).

Bind reads and actions to the original window and WebContents. The deadline includes waking a frozen page. A replacement page can reuse the view ID while an old operation is still unwinding.

Borrow the Chrome DevTools Protocol debugger only while available. Release that attachment on every exit. Taking over another attachment interferes with DevTools and can keep a background page awake.

### User takeover

Real keyboard or pointer input, opening DevTools or explicit takeover interrupts automation immediately. Distinguish the controller's own synthetic input. Detach the debugger, cancel pending approvals and keep the view unavailable to agents until the user gives it back.

Show the responsible agent in the pane. Measure recent activity from receipt on the desktop because hub and desktop clocks can differ. An expired activity notice cannot release a user takeover.

See [collaboration safeguards](../../SECURITY.md#agent-collaboration) and [desktop isolation](../../SECURITY.md#desktop-and-web-content).
