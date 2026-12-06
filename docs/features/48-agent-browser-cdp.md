# 48 — Agent browser extraction and CDP automation

## Context

Managed coding agents using Agent Collaboration ([47](47-agent-collab.md)) often need to inspect web documentation or verify and interact with web apps running inside the desktop app's native `WebContentsView` browser panes ([45](45-web-apps.md)). Handing an agent arbitrary page evaluation, unrestricted DevTools access, or permanent debugger attachment would expose cookies, `localStorage`, passwords, hidden DOM content, or Hub origins, and would let a misbehaving agent fight the user for control of a tab.

## Goals / non-goals

**Goals**

- Wire desktop `read_browser` and `list_browser` to a fixed, read-only document extractor running in an isolated Chromium world (`desktop/src/browserExtractor.ts`) on `BrowserHost`-owned `WebContentsView` instances.
- Provide structured per-action browser automation (`browser_act`, plus `browser_takeover_status`) via on-demand `webContents.debugger.attach('1.3')` (`desktop/src/browserCdp.ts`), supporting `navigate`, `snapshot`, `click`, `type`, `press_key`, `scroll`, `wait_for_selector`, and `screenshot`.
- Require explicit, single-use user approval bound strictly to `(agentSession, viewId, browser_act:<action>)` for every automation action, even within the same workspace or under Full Access.
- Guarantee immediate user takeover at any time on real pointer/keyboard input or explicit takeover request: abort in-flight CDP operations (`user_takeover`), detach `webContents.debugger`, lock out further agent automation until explicit user re-authorization, and propagate takeover events back to the hub.
- Bridge `agent -> Node -> Backend -> (stdio | hublink) -> Desktop` through one transport-agnostic RPC contract ready for both built-in local desktop and remote mode.

**Non-goals**

- Arbitrary agent-supplied JavaScript execution in guest pages.
- Browser automation or cross-origin DOM reading inside WebUI iframes (returns `unsupported`).
- Keeping `webContents.debugger` permanently attached while idle, or operating on untracked views, VS Code views, app windows, or Hub origins.
- Granting port-forwarding permissions (`grantForward`) during agent-initiated `navigate` actions.

## Design

### Isolated `read_browser` document extractor (`desktop/src/browserExtractor.ts`)

- Operates exclusively on views tracked by `BrowserHost` (`getTrackedView(viewId)`), refusing untracked views (`not_found`) and unsafe or Hub-origin URLs (`safeWebUrl`, `invalid_url`). A view's id is the one `BrowserHost` tracks: a browser pane's is `<machine>|<pane id>` (the page's frame key), a popup's its own; `list_browser` lists them, and `open_browser` answers the id of the pane it has the pages open.
- Runs the constant, non-interpolated `READ_BROWSER_EXTRACTOR_SCRIPT` in isolated world `9471` via `webContents.executeJavaScriptInIsolatedWorld` (`userGesture: false`), falling back to an isolated CDP world (`Page.createIsolatedWorld` + `Runtime.evaluate(contextId)` with immediate detach) only if the adapter lacks `executeJavaScriptInIsolatedWorld` — never main world `0`.
- Strictly excludes:
  - all form values and states (`input`, `textarea`, `select`, `option` subtrees; `.value`, `.defaultValue`, `.checked`, password inputs, and hidden inputs);
  - hidden DOM content (`display: none`, `visibility: hidden`, `visibility: collapse`, `aria-hidden="true"`, `[hidden]`, `[inert]`, `script`, `style`, `noscript`, `template`);
  - `document.cookie`, `localStorage`, `sessionStorage`, auth headers, bearer/API tokens, URL credentials, and sensitive query parameters.
- Applies a second host-side sanitization pass (`sanitizeExtractedPayload`) and enforces hard output caps (64 KiB text, 100 headings, 200 links, 200 interactive descriptors) and execution timeouts.

### On-demand CDP 1.3 automation & immediate user takeover (`desktop/src/browserCdp.ts`)

- Attaches `webContents.debugger.attach('1.3')` only for the duration of a single operation and unconditionally detaches in `finally` on completion, timeout, error, view close/unload, DevTools open, or user takeover.
- Marks the view exempt from background lifecycle freezing (`BrowserHost.setAutomationActive`) only while an operation is active.
- Structured actions:
  - `navigate`: validates `safeWebUrl(url, origin)` before attaching and re-checks the post-navigation URL; never grants port forwards.
  - `snapshot`: executes a fixed read-only isolated-world scan producing deterministic `e1..eN` refs, selectors, and coordinates while excluding password/hidden inputs and form values (and never exposing AXTree `value` fields).
  - `click`, `type`, `press_key`, `scroll`: resolve optional `ref`/`selector` in an isolated world and dispatch bounded CDP `Input.*` events with narrow synthetic-input matching so the controller's own dispatched events do not self-trigger takeover while any unexpected key (such as `Escape`) or user click does.
  - `wait_for_selector`: polls an isolated-world selector check with abortable sleeps so takeover cancels immediately.
  - `screenshot`: calls `Page.captureScreenshot` with a hard 2 MiB decoded byte cap (`screenshot_too_large`).
- **Immediate user takeover**: `BrowserHost` forwards `before-input-event`, `input-event`, `devtools-opened`, and teardown events to `BrowserCdpController`. Any real user keyboard or pointer input on an active or agent-controlled view — or an explicit `takeOver(viewId)` call — synchronously detaches `webContents.debugger`, aborts any in-flight operation with `user_takeover`, locks the view against subsequent agent calls without re-attaching the debugger, and emits a `browser.takeover` event until `reauthorize(viewId)` is explicitly invoked. The hub keeps the views taken over (the pages' snapshot `takeovers`, events `browser_takeover` and `browser_view_closed`), and every page of the hub shows each in a card over the page with its address: **Give back to agents** (`POST /api/p/collab/browser/{viewId}/reauthorize`) or **Keep control** (the card goes, the view stays the user's).

### End-to-end call chain & authorization (`desktop/src/hubBridge.ts`, `backend/hosts/common/collab-bridge.ts`, `backend/features/collab/`)

1. **Agent -> Node -> Backend**: An agent's node relays its calls from its `collab.sock` (`backend/features/collab/machine/relay.ts`) as streams of op `collab.mcp` over the node's own agent connection; the backend takes the node's id from that connection and acts only as the sessions bound to that node (`session_principal_mismatch` otherwise), while `POST /api/p/collab/mcp` serves paired clients, each acting only as its own sessions, and refuses `X-Collab-Node` (`node_identity_refused`) ([47](47-agent-collab.md#callers-and-sessions-hubts-storets-machinets)).
2. **Backend authorization**: `CollabService.toolBrowserAct` enforces workspace Collaboration MCP enablement (`collab_mcp_disabled`), `uiActions` capability, `isSafeBrowserAutomationUrl`, object kind checks, and `evaluateActionPolicy(..., { browserAutomation: true })`. Every `browser_act` action requires a fresh single-use approval bound strictly to `(agentSessionId, viewId, "browser_act:<action>", workspaceKey)` — preventing reuse across sessions, views, or different actions.
3. **Backend -> (stdio | hublink) -> Desktop**: `buildCollabDesktopBrowserBridge` (`backend/hosts/common/collab-bridge.ts`) implements both `BrowserExtractorBridge` and `BrowserCdpBridge` over `DesktopControlChannel` (`backend/hosts/desktop/bridge.ts`). In built-in desktop mode, `serveParent` (`backend/hosts/desktop/serve.ts`) supplies a `stdio` channel wired into `HubHost` (`desktop/src/hub.ts`) and `DesktopBrowserBridge.attachLocalHub` (`desktop/src/hubBridge.ts`). In remote mode, see below. Unsolicited `browser.takeover` events from Desktop immediately cancel pending `browser_act:*` approvals and abort in-flight calls on the hub.
4. **User takeover & re-authorization routes**: `GET /api/p/collab/browser/{viewId}/status`, `POST /api/p/collab/browser/{viewId}/takeover`, and `POST /api/p/collab/browser/{viewId}/reauthorize` (all `owner: 'backend'`, mutations guarded by `operate` access and audited).

### Remote hubs and per-hub views (`desktop/src/remoteBrowser.ts`, `desktop/src/hubBridge.ts`)

- **The channel**: once the app's hublink session to a paired hub is up and the hub's hello offers capability `browser.control`, `RemoteBrowserLinks` opens one channel to `GET /api/p/collab/desktop` over that session and attaches it to `DesktopBrowserBridge` as that hub (`attachHublinkPeer(peer, hubId)`). The hub's calls (`{t:'rpc', req}`) and the app's answers and takeover events (`{t:'rpc_res', res}`, `{t:'rpc_event', event}`) are `DesktopControlMessage`s; the hub's side is `desktopControlOverChannel` (`backend/hosts/desktop/bridge.ts`). The channel belongs to the session: a disconnect, revocation or removal of the hub closes it and detaches the hub; a hub that refuses it (a user below `operate`) is not asked again until the next session.
- **Per-hub views**: every peer of `DesktopBrowserBridge`, the built-in hub included, is a hub, and reaches only the browser views of that hub's windows (`hubOf`: a view's window, the main window's current hub or a detached window's). It lists only those; for any other view id `read`, `act`, `takeover`, `reauthorize` and `takeoverStatus` answer as for a view that is not tracked (`not_found`), so a hub can neither see, read, drive, lock nor unlock another hub's view (or the built-in hub's). Takeover and view-closed events go to the view's hub only.
- **On the hub**: only a paired `desktop` device of a user with `operate` attaches a channel (others get `403`), audited as `collab.desktop_attach`; a device's new channel replaces its earlier one. Calls go to the built-in app's stdio channel, the app owner's browser, only when they act for the app's own windows: an HTTP call of `client: 'desktop'`, or a tool call of a session whose `origin` is `desktop` (registered by those windows, or spawned by `start_agent` from such a session, [47](47-agent-collab.md#callers-and-sessions-hubts-storets-machinets)); a paired device's calls and those of agents it started never do. Every other call goes to the paired desktop attached last, as long as every attached desktop belongs to the same user; with several users' desktops attached the hub sends a call to none (`unavailable`), since agent sessions carry no user to choose by. A `browser_act` that reaches no browser is `unavailable` at once, without an approval. A `browser_act` approval (`POST /api/p/collab/approvals/{id}`) is decided only by the user of the browser the session's calls reach (`BrowserCdpBridge.decider`): the app's own windows for its stdio channel, a paired `desktop` device of the attached desktops' user otherwise; anyone else gets `403 forbidden`. Desktop views carry no workspace binding (only the window, and so the hub, they belong to), so `list_browser` lists every view of the hub's windows. An answer settles only a call sent on its own channel.

## Alternatives considered

- **Leaving `webContents.debugger` permanently attached**: rejected because idle debugger attachment conflicts with user DevTools, increases attack surface, and breaks Chromium tab freezing/lifecycle expectations.
- **Evaluating extraction scripts in main world `0`**: rejected because hostile page scripts can monkey-patch globals, intercept return values, or observe injected helpers.
- **Reusing one session-wide or view-wide browser approval**: rejected because approving a read-only `snapshot` must never authorize `click`, `type`, or `navigate`, nor carry across views or sessions.

## Failure modes

- **Desktop offline or disconnects mid-call**: `buildCollabDesktopBrowserBridge` fails pending RPCs cleanly and returns `{ status: 'unavailable', code: 'unavailable' }`.
- **Several users' desktops attached to one hub**: calls return `unavailable` until only one user's desktops remain.
- **A view of another hub's window**: answered as an untracked view (`not_found`), without attaching the debugger or changing its takeover state.
- **A caller without a desktop app (`client: 'remote'` from a device that is not a paired desktop, such as the mobile PWA)**: returns `{ status: 'unsupported', code: 'unsupported' }` for `list_browser`, `read_browser`, `browser_act`, and `browser_takeover_status`.
- **User takes control mid-operation or while approval is pending**: Desktop detaches `webContents.debugger` synchronously, aborts the in-flight CDP call with `user_takeover`, locks the view, and pushes `browser.takeover` to the hub, which cancels pending approvals and propagates `user_takeover` back to the agent until the user explicitly re-authorizes.
- **View closed or unloaded mid-operation**: `BrowserHost` notifies `BrowserCdpController`, which aborts the operation with `not_found`, detaches the debugger, and clears cached refs and takeover state.
- **Workspace Collaboration MCP disabled mid-call**: cancels pending approvals and aborts active calls immediately (`collab_mcp_disabled` / `approval_cancelled`).

## Security

See the **Agent Collaboration** section in [SECURITY.md](../../SECURITY.md) for the full threat model and invariants.

## Testing

- `desktop/src/browserCdp.test.ts` — executes `READ_BROWSER_EXTRACTOR_SCRIPT` in an isolated VM DOM with trap getters on `document.cookie`, `localStorage`, `sessionStorage`, and form `.value`/`.checked`; checks output bounds, timeout, untracked/Hub-origin refusal, isolated CDP fallback, all 8 CDP 1.3 actions, `safeWebUrl`, detach-on-completion/error/close, immediate keyboard/pointer/explicit takeover & re-authorization, `DesktopBrowserBridge` RPC dispatch, per-hub views (each hub lists, reads, drives, locks and hears only its own windows' views), and a remote hub over a real hublink session (memory transport, Noise IK, mux) reaching the app through `RemoteBrowserLinks` for extraction, an action and a user takeover, with the channel opened only on hubs offering `browser.control` and closing with its session.
- `backend/hosts/common/collab-bridge.test.ts` — `GET /api/p/collab/desktop` for paired desktop devices only, an approved agent `browser_act` reaching the attached app (decided by that desktop's user, `403` for another user's desktop), takeover events back, replacement per device, refusal with several users' desktops attached, and answers settling only their own channel's calls.
- `backend/features/collab/cdp.test.ts` — strict single-use `(agentSession, viewId, action)` approval binding (rejects mismatched session, view, action, and reuse), MCP-disabled refusal and mid-flight cancellation, Hub-origin and non-browser object refusal, offline `unavailable` / WebUI `unsupported`, `user_takeover` propagation and view-only HTTP guard checks, plus end-to-end `agent -> Node relay -> Backend -> (stdio mux & hublink) -> Desktop` call chains, and a published built-in hub whose own browser a paired desktop of another user reaches neither directly nor through an agent it started (`unavailable`), nor decides its approvals (`403`), while the app's windows and the agents they started do.
