# 48 — Agent browser extraction and CDP automation

Collaborating agents ([47](47-agent-collab.md)) read and drive the pages of the desktop app's browser panes ([45](45-web-apps.md), [32](32-browser-and-ports.md)): `read_browser` returns what a fixed read-only extractor finds, and `browser_act` runs one structured action through the Chrome DevTools Protocol after the user approved it, while the user can take a page back at any moment.

## Context

The pages live in the desktop app's `WebContentsView`s, while agents talk to a hub, possibly a remote one the app is paired with. Letting an agent evaluate script in a page, open DevTools or keep a debugger attached would expose cookies, storage, passwords, hidden content and the hub's own origins, and would let a misbehaving agent fight the user for a tab. A page's own scripts control its main world: they can patch globals, intercept return values and observe injected helpers.

## Decisions

- **A fixed extractor in an isolated world.** `read_browser` runs a constant script in an isolated world (an isolated CDP world where Electron's call is missing), never the page's main world. It leaves out form values, hidden content, cookies, storage and credentials, and the desktop app sanitizes its output again. No agent-supplied JavaScript runs in a page.
- **Structured actions only.** `browser_act` offers a fixed set of actions (`navigate`, `snapshot`, `click`, `type`, `press_key`, `scroll`, `wait_for_selector`, `screenshot`), never evaluation.
- **The debugger is attached for one operation.** It is detached after each, also on error, timeout, the view closing or a takeover, and the view is exempt from background freezing only meanwhile. Rejected: a debugger left attached, which conflicts with the user's DevTools, widens the attack surface and breaks Chromium's freezing of background tabs.
- **An approval per action.** Every `browser_act` needs a single-use `SensitiveActionGate` confirmation bound to `(session, view, browser_act:<action>, workspace)`, also within the agent's flat collaboration trust pool ([47](47-agent-collab.md)) and under Full Access. Rejected: dropping browser confirmation alongside inter-agent approval popups, or a session-/view-wide approval under which approving a `snapshot` would authorize `click`, `type` or `navigate`, or carry across views. An action that reaches no browser fails `unavailable` without asking anyone.
- **The user takes over at once.** Real keyboard or pointer input on a controlled view (the controller's own synthetic input excepted), DevTools opening on it, or an explicit takeover detaches the debugger synchronously, aborts the operation and locks the view against agents until the user gives it back; the hub cancels the view's pending approvals.
- **Nothing beyond the panes.** Only views the desktop app's `BrowserHost` tracks, only `http(s)`, never the hub's origins; `navigate` never grants a port forward.
- **One contract over stdio and hublink.** The hub reaches the app's browser through one control channel: the built-in hub's stdio, or for a remote hub a channel the app opens over its hublink session when the hub's hello offers `browser.control` ([46](46-remote-mode.md)).
- **Each hub sees only its own windows' views.** In the app, a hub (the built-in one included) lists, reads, drives, locks and unlocks only the views of its windows; any other view id is answered as untracked.
- **The pane says while an agent drives its page.** Under its address, a notice names the agent, says that a click or a key on the page takes it over, and offers Take Over (the explicit takeover) and Stop (the chat's agent ends, asked first while it works); both are on the notice, since they are what the user reaches for while an agent acts. An agent drives a page for two minutes after its last `browser_act` done on it, while its session runs; the activity entry names the view (`view`), and the time is when the page heard of it, so a hub's clock that differs cannot keep the notice up. A page taken over says so with Give Back, and its notification card is not shown when it was taken from the pane, which already says it. Rejected: the desktop app's own record of the views agents control, which knows no agent and lasts until the user's next input, so it would name nobody and stay up long after the agent left; and a notice kept until the page is taken over, for the same reason.
- **Whose browser a call reaches, and who approves.** On the hub only a paired `desktop` device of a user with `operate` attaches a browser. Calls acting for the app's own windows (an HTTP call of those windows, or an agent session whose `origin` they are) go to the built-in app's stdio channel, its owner's browser; every other call goes to the paired desktop attached last, and only while every attached desktop is the same user's: with several users' desktops attached, none, since agent sessions carry no user to choose by. An approval is decided only by the user of the browser the call reaches.

## Invariants

- A browser pane's view id is `<machine>|<pane id>`: what `open_browser` answers (`backend/features/collab/service/browser.ts`), the browser plugin's frame key (`web/src/plugins/browser/frames.ts`) and the id the desktop app tracks the view by.

## Security

[SECURITY.md](../../SECURITY.md) ("Agent Collaboration", "The browser") holds the guarantees.
