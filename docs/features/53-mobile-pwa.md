# 53 · Mobile PWA

The Mobile PWA (`mobile/`) is a phone's client of a hub: a home list of what needs the user and what is open in panes, chat and terminal pages, and lock-screen notifications of its agents for phones paired through the Cloud. Pairing, the transports and the `mobile` device class's operation set are [46](46-remote-mode.md)'s.

## Context

- A phone shows the app only now and then, while agents work for minutes or hours, so that an agent waits for a decision or finished its turn has to reach the lock screen. A browser delivers to a web app that is not open only through Web Push: the platform's push service wakes the app's Service Worker with a payload a VAPID-authenticated sender posted.
- What the user does there is answer and steer agents. A coding agent CLI's screen is drawn for a desktop pane of a hundred columns or more, and a phone's keyboard lacks Esc, Tab, Ctrl and the arrows.
- A phone's link and memory are small next to a hub's chats (thousands of events) and terminals (megabytes of output) on many machines.
- The screen is a narrow column under a status bar and over a home indicator, with a keyboard that covers half of it. The app is the same product as the desktop app: its design language ([24](24-design-tokens.md)), components ([52](52-ui-components.md)) and words, at a finger's size.
- iOS and Safari set limits the design follows: iOS reads `apple-mobile-web-app-status-bar-style` only when the app is added to the Home Screen, and a Home Screen app's storage is apart from Safari's; iOS 26 and later paint the strip under the status bar in the color of the opaque, fixed or sticky, full-width box at the page's top and lay a blur there when they find none, and from 26.1 lay it over a page drawn under the status bar (`black-translucent`) whatever it draws; iOS resizes only the visual viewport for its keyboard, and an installed app reports the layout viewport (`vh`) wrong; iOS zooms into a field whose text is smaller than 16 px; iOS suspends a hidden page soon after, without `pagehide` or `freeze`; a touch screen leaves the last tapped element in `:hover`.

## Decisions

### Screens

Two levels and a menu (`mobile/src/App.tsx`): the home list, a session's page (a chat or a terminal) over it, and layers over either. Rejected: a bottom tab bar (four places a thumb moves between, each with its own list of the same agents, always on screen). Non-goals: sizing a terminal to the phone unasked; files, VS Code, GUI windows, port forwarding and the vault (outside the device class); a chat's images, `@` mentions, rewinding, forking, renaming and folder trust; lock-screen notifications for a hub paired directly.

### Navigation

Where the user is is a stack (`mobile/src/app/nav.ts`), and every place entered is an entry of the browser's history holding the whole stack, so the back gesture leaves one place at a time and never the app from inside it, and a reload shows the places as they were. Keeping the stack in the page's own state was rejected: the back gesture would leave the app from any page. Row selection pushes an entry of its own, so Android's back ends selection. A notification's target opens its page above the home list, so back leads home. The chat or terminal page the user was on is shown again at the next start, per hub.

### The home list

- **What needs the user first**, then what is open in the panes of each workspace, as in the desktop app. Listing every chat was rejected: a hub keeps every chat it ever ran; the others are the menu's Chats not open.
- **Approve is held** (`HoldButton`): it cannot be taken back, and a tap in passing must not grant it; a click that cannot be held (a screen reader's) asks in a dialog, and both wait for the hub's answer so nothing is sent twice.
- **A row's long press is always its sheet** of actions, the kit's touch menu ([52](52-ui-components.md#menus-come-from-commands)), or its check mark while its list selects; holds to confirm go on buttons, never rows. A long press that starts on one of the row's own controls is the control's (Approve's hold, an icon button's name), never also the row's: holding Approve would otherwise open the sheet over it halfway through the hold.
- **Gestures are told until used.** A phone has no hover to tell its gestures, so a quiet line says them (the rows' hold, the terminal's drag, hold and pinch) until the gesture is used once or the line is dismissed. Tooltips were rejected: a hint shows on a long press, so it cannot be what tells of one.
- **No chat is deleted from the phone**, one or several: it cannot be undone and a tap in passing is easy; archiving, with its Undo, puts a chat away.
- **Muted sessions are read as the hub reads them** for notifications (`model/workspaces.ts` uses the hub's `backend/shared/push/layout.ts`): never among what needs the user, and no banner or local notification while the app is open.
- A row's time is never after the phone's now: a hub's or a machine's clock ahead of the phone's says "just now".

### The menu

- **A hub's name** (`model/hubName.ts`) is the one the user gave it on this phone, else the hub's own, else, for a hub of an earlier release that tells none, its host's name as its machines list tells it (kept apart from the hub's own, which replaces it once told), else "Hub" and the short fingerprint of its pinned key; never its id or its key. Every list of hubs shows the short fingerprint, which tells two hubs of the same name apart and is the start of the one the hub's own screen shows. The hub tells its name on every connection (`hub_name` of `GET /api/backend/config`): putting it in hublink's hello reply was rejected, since a released version's hello codecs are frozen and the reply is sent before the hub knows the device is paired. A Cloud pairing stored with the hub's id as its name is shown as unnamed until the hub tells its name; nothing stored is migrated.
- **Appearance is the phone's own**, kept on the phone: the desktop's appearance settings belong to its own host (`owner: 'ui'`), which no operation of the phone's set reads. Contrast and reduced motion follow the system's settings. The language is kept in IndexedDB too, where the Service Worker, which cannot read the page's `localStorage`, finds it to word notifications.

### Selecting rows

The rows of the home list's workspaces, of Chats not open and of the actions of unknown outcome are selected together in the touch form of [52](52-ui-components.md#selection), on the kit's model (`app/selectMode.ts`, `ui/Selecting.tsx`).

- Selection starts from a row's sheet (**Select**), or by holding a row that has no sheet; a button in every list's bar was rejected as clutter for a mode used now and then. A tap then checks a row and opens nothing; what needs the user takes no part.
- The actions at the page's foot count the rows each applies to and are guarded by what they cost ([52](52-ui-components.md#guards)); an action of unknown outcome is still sent again one at a time, each confirmed.
- One operation per row (the hub takes one chat or terminal per request) runs through the phone's queue (`app/batch.ts`); once the session ends nothing more is tried, and nothing is sent again later by itself.

### Visual design

The app defines no color of its own: it draws with the web UI's tokens, controls and kit, as the desktop app draws them. Colors of the phone's own (the logo's, a card per row) were rejected: the phone would look like another product.

- Layers are told apart by the tokens' neutral greys alone: no shadow, gradient or backdrop filter. One accent, used as on the desktop ([24](24-design-tokens.md#color-themes-change-only-the-accent)); color is state: a row's state is its dot, through the kit's `Status`.
- **A finger's sizes.** The root font size is the touch root whatever the pointer, so every size of the kit grows with it and fields keep a size iOS does not zoom into; rows, bars, controls and keys take the touch sizes ([24](24-design-tokens.md#sizes-for-a-pointer-and-for-a-finger)). The desktop's 13 px root was rejected: its 24 px rows are a pointer's.
- **Icon buttons by their place.** The kit's icon buttons take a finger's size from the place they are in, as on the desktop they take one of their two sizes: in a bar (a page's, a dialog's head) a bar high and wide, elsewhere (a row, a group's head, a notice) a touch control. The kit's own sizes, grown with the touch root, were rejected: a row's "⋯" would be 25 px beside Approve's 36.
- **What a pointer finds by hovering, a finger finds by holding.** Hover styles apply only under `@media (hover: hover)`, and what the desktop reveals under the pointer is always shown (`@media (hover: none)`). A control's hint shows on a long press, which names an icon button without pressing it.
- **What cannot act says why**, as on the desktop ([52](52-ui-components.md#hints-and-why-a-control-cannot-act)): it stays focusable, its reason in its hint or under its sheet's item. While the phone is not connected to its Hub, everything that would ask the Hub (Refresh, Fit to phone, a sheet's actions) says so.
- The Cloud Portal in a narrow window is arranged as this app is (a home list entered a level at a time, rows of two lines, sheets), its sizes following the pointer ([24](24-design-tokens.md#sizes-for-a-pointer-and-for-a-finger)); a wide window keeps the desktop's ([52](52-ui-components.md#the-cloud-portal)).

### The whole screen and the keyboard

- **The status bar**: `apple-mobile-web-app-status-bar-style` is `default`, and every screen's top bar (`ui/AppBar.tsx`) is sticky, opaque and in the bars' grey, never translucent or filtered, so iOS 26 continues it under the status bar; elsewhere `theme-color` gives the same grey, and while a dialog or a sheet is open the grey under its backdrop, so the bar dims with the page (iOS 26 takes the top bar's color, which the backdrop covers already). `black-translucent` was rejected for iOS 26.1's blur. An app added to the Home Screen while it said `black-translucent` keeps it until it is added again (and paired again, its storage being apart).
- **The keyboard** (`app/viewport.ts`): the shell and a dialog's backdrop follow the visual viewport (`--vv-height`, `--vv-top`), so inputs, keys and dialogs sit right above the keyboard and the page itself never scrolls; without `visualViewport` they are `100dvh`. Window `resize` was rejected (iOS does not resize the layout viewport for its keyboard), and no stylesheet sizes by `vh`.
- Bars, lists, sheets, dialogs and a terminal's view keep clear of the safe areas, also in landscape; nothing bounces the page (`overscroll-behavior: none`).

### Terminals

- **The desktop's terminal**: Ghostty's emulator, renderer and key encoder (`web/src/vt`, [26](26-web-terminals.md)) on the phone's stream of the terminal protocol ([22](22-terminal-protocol.md)). An emulator of the phone's own was rejected: it lacked application cursor keys, bracketed paste and cursor visibility, and redrew the whole screen per output.
- **Every key of the key bar is key events** through the encoder for the program's modes, never bytes of its own (`mobile/src/terminal/keybar.ts`); `web/src/__tests__/testdata/vt-keys.json` pins them for the desktop and the phone alike.
- **The input field keeps nothing** (`mobile/src/terminal/softKeyboard.ts`): text inserted without keys (predictions, dictation) is typed at once, so the keyboard has nothing to correct or replace, and an input method's composition is typed once, when committed.
- **More history comes by attaching again** with more lines. `terminal.read` with lines was rejected: herdr-core scrolls a program on the alternate screen for every viewer.
- **Typing is never queued while disconnected**, and input whose outcome the session's end leaves unknown is kept with the actions of unknown outcome, never sent again by itself.

### Size

A terminal's size is the size of the viewer that set it last ([21](21-terminal-core.md)), the same for every client, so a phone that set it would make every full-screen program on the desktop, an agent's TUI among them, lay itself out again for a narrow screen each time the phone looks. So the phone attaches without a size (`cols` and `rows` 0, [22](22-terminal-protocol.md)), types without resizing, and shows the terminal in readable text (`READABLE_FONT_PX`, `mobile/src/terminal/fit.ts`) wider than the screen, the view following the cursor, two fingers zooming. **Fit to phone**, one tap away, takes the size until the user restores it or leaves the page; no client is told how many others show a terminal, so the phone never takes the size by itself.

Rejected: shrinking a desktop pane to the screen's width (7 px text); an observing attach (an observer cannot type); attaching with the terminal's current size (herdr-core gives a terminal the size of the viewer that typed last, so a phone typing after the desktop resized would take it back); zooming with a CSS transform (glyphs drawn at the desktop's size lose their shapes).

### The agent's preview

A terminal that runs a coding agent whose transcript the machine reads shows the desktop's Terminal Advanced Preview ([35](35-agent-native-view.md)) over it, with the phone's answers to what the curtain asks of its client (`mobile/src/terminal/preview.ts`). A preview of the phone's own was rejected: the desktop's curtain already reads every agent's transcript, types into the terminal safely and lets the user choose a session.

- **Open by default**, unlike the desktop: a TUI drawn for a desktop pane is too small or too large on a phone, and its prompt needs a keyboard; the transcript reads as a chat, and the Send to Terminal bar types into the TUI.
- **No split while the phone is upright**: half of the screen shows neither the conversation nor the prompt in full.
- **The preview never takes the screen from under the user**: a session the hub finds while the user types on the page, or while the keyboard is open, holds the curtain folded and marks the bar's switch.
- **While the agent waits in the terminal**, the curtain folds onto the terminal and its key bar's answers, and comes back once it no longer waits. The fold is kept in memory apart from the form the user picked; keeping it as the user's form (as the desktop does) was rejected, since the phone would stay on the terminal after the user answered and after a reload.
- **The phone does not read `plugins.agents.enabled`** (the device class reaches no setting): the hub tells a session in the terminal's record only while the plugin is on, which is what the preview needs.
- **A transcript's long poll has a queue of its own** (`ops/client.ts` `poll`): in the commands' queue each would hold a command's place for seconds.

### Sync

The phone reads of its hub only what it shows (`mobile/src/app/hubController.ts`).

- **Connecting reads the chats' states, the machines and each ready machine's layout**, not a machine's chat or terminal list. Chats not open are read when that page is entered.
- **Reading starts nothing**: every read of a machine's terminals is a passive `sub` ([22](22-terminal-protocol.md)), so the hub connects only to a terminal core that runs. A machine without one shows as having no open session until the hub tells it connected to one; only attaching a terminal from its page brings a core up, as the desktop does for the machines it shows. The chats' reads start no chat host either.
- **A chat's page attaches with the latest stored events** and pages back on demand; the events of the last chats left are kept, bounded, so coming back attaches after them. A command on a chat no page shows (the home list's quick answer) attaches after every stored event (`AFTER_ALL`), replaying none.
- **The web UI's modules are shared, not copied**: the conversation view and its transport-agnostic chat client (`web/src/conversation/{chatProtocol,chatSourceCore}.ts`), the terminal, the terminal preview, Markdown and the kit (`web/src`, with one React and one copy of each store, `resolve.dedupe`); the phone never imports `web/src/plugins/`, `web/src/host/`, or desktop transports (`lib/transport`, `lib/portSocket`), enforced by `scripts/check.sh`. What they keep by a machine's ids (the preview's form, drafts, reading positions, kept chat events) is kept in the scope of the hub shown (`web/src/lib/clientScope.ts`), since two hubs may have machines, chats and terminals of the same ids, and is forgotten with the hub; the desktop sets no scope. Markdown's renderer loads with a chat page's chunk, so text is rendered from the first paint rather than shown raw over a slow link.

### Notifications

Phones paired through the Cloud get lock-screen notifications of their hub's agents once switched on for that hub, while the hub is signed in to a Cloud ([46](46-remote-mode.md#the-cloud)). While the app is open it tells of the same transitions itself, with a banner and local notifications.

- **The Cloud relays; the hub sends no Web Push itself.** With VAPID keys of its own the hub would keep each phone's raw push endpoint and keys, and the phone would have to learn the hub's VAPID key when pairing; the Cloud already holds the subscriptions and relays only ciphertext. A direct pairing therefore has no lock-screen notifications.
- **End-to-end encrypted to a push key of the phone's.** The phone makes an X25519 push key per account and hub when claiming a Cloud pairing (its private half non-extractable in IndexedDB); the hub keeps it once the administrator confirms the pairing, and seals each payload to it with HPKE (RFC 9180, `backend/shared/push/`). The claim's proof of possession does not cover the push key, so the hub also requires the phone to confirm it over its own Noise session with its target: a Cloud cannot substitute a key of its own and read the previews.
- **The phone tells its hub the routing id** the Cloud answered for its subscription (`PUT /api/push/target`), on every connection while notifications are on, rather than the hub polling the Cloud for its targets. The push routes act on the device of the session they came over, never on one a request names.
- **The hub observes agents itself.** A terminal agent is detected only while something follows its machine's terminal core ([25](25-agent-detection.md)), so the hub follows every machine a phone with an enabled target, or a device with an open session, may view (`backend/kernel/devices/watch.ts`): one observer per machine, connecting only to a core that runs and starting none.
- **The layout decides, as the home list counts it.** A session in a pane of a tab and workspace not muted is told; one only in muted panes is not; one in no pane is told when it waits for the user (a chat an agent started for a collaboration that nobody opened would otherwise never reach the phone) and not for a finished turn. The hub reads the layout when a notification is about to leave and keeps it until the core tells of a change (rejected: following every machine's layout over a connection of its own for notifications that come seldom). A layout that cannot be read lets the notification go: a phone not told of an approval it waits for costs more than one notification too many.
- **A phone in use is told by its own app; what it is not told is held.** The phone says over its session when its page is hidden and shown again (`PUT /api/push/presence`, sent in the `visibilitychange` handler itself because iOS suspends a hidden page soon after). What a phone in use is not told is held for it (the latest per session, bounded, for minutes) and told once it is no longer in use, only if it still holds (the agent still waits, the turn is still unseen). Rejected: dropping it (iOS suspends the page at once while its session stays until the hub's probes end it, about 100 s, when the user most needs the lock screen); the signal alone (iOS may suspend the page before its request leaves); holding alone (every notification after locking the phone would wait for the probes); ending the session when hidden (switching apps for a moment would cost a new connection, through the Cloud's WebRTC, and every subscription again); telling what was held whatever became of it (an answered block would be told as if it still waited).
- **Desktop presence pauses phone pushes and flushes unhandled alerts when you step away.** While the user is active at the desktop (default `notifications.mobileWhenDesktop = suppress_active`), notifications for that user's phones are held in a separate per-session desktop-held queue (`backend/kernel/devices/push.ts`) rather than the phone-foreground queue: it has no 10-minute expiry so a long coding session never silently discards an unanswered approval, stays bounded by replacing older entries of the same session with a 24-hour safety cap, and re-validates status, chat read position, layout mutes and grants before delivering when the desktop screen locks, disconnects, or stays idle past the activity lease. Rejected: dropping while desktop is active (stepping away for coffee seconds before an approval would lose it) or sharing the 10-minute mobile-foreground TTL (working for over 10 minutes before locking the screen would drop unhandled alerts). Users who want complete silence whenever the desktop app is open can choose `suppress_open`, which drops pushes without deferred flushing, or `always` to deliver unconditionally. Built-in desktop stdio sessions normalize to `owner` to match Cloud-paired owner phones, while remote hub sessions are strictly scoped by authenticated user so one user's desktop never suppresses another's phone.
- **Nothing is retried.** A failed relay request is dropped: a late notification of a turn that may be over misleads, and the next transition is told anyway.
- **Every Cloud pairing of one account on a phone is one Cloud device**, so its hubs share one routing id per browser subscription (`mobile/src/push/forget.ts`): removing one pairing either ends the Cloud's registration (no other pairing uses it) or moves the others to a new subscription, so the removed hub's relays are refused. Removing a hub is the phone's own; the hub lists the device until it is revoked there.
- **Declarative Web Push (iOS 18.4) is not used**: the Cloud delivers the encrypted envelope only, so a notification shows once the Service Worker has opened it; one it cannot open shows a generic reminder, never the ciphertext.

### Hubs and phones of other releases

hublink connects clients and hubs across releases (AGENTS.md rule 7), so the phone and the hub each tolerate the other's missing parts:

- A hub that tells no `hub_name` leaves the pairing's name as it is, else its host's name from its machines, else "Hub" and the fingerprint.
- A hub that ignores `passive` brings a machine's terminal core up when its layout is read.
- A hub that tells a terminal agent gone without `agent_left` also says so when it only stopped observing: the phone keeps the agent and reads the machine again when the app returns to the front or reconnects. Such a hub sends no lock-screen notification of a terminal agent no client follows.
- A hub that refuses the push target sends no notifications, and the phone says so on that hub's switch; one that refuses the presence is not asked again on that session and holds what it does not tell until the session ends.
- A phone that reports no presence counts as in use while its session is open and is told what was held when the session ends.
- An earlier hub ignores the extra presence fields (`focused`, `screenLocked`, `mobilePolicy`) on `/ws` `active` messages; an earlier desktop client that omits `mobilePolicy` defaults to pausing phone pushes while active.

## Invariants

- Nothing whose outcome is unknown (an approval, a message, terminal input, a session's choice) is sent again by itself: it is kept with the actions of unknown outcome and sent again only when the user confirms ([46](46-remote-mode.md#the-mobile-pwa)).
- The phone's reads start no terminal core and no chat host; only attaching a terminal or a chat as an operator does.
- The phone never sizes a terminal unless the user asks.
- The app's stylesheets, and the web UI's it loads, style hover only under `@media (hover: hover)`, and the kit's icon buttons take their size from their place (`mobile/src/__tests__/stylesheets.test.ts`); the app's own define no color, shadow or backdrop filter (`backend/scripts/css-tokens.ts --check`).
- A notification's plaintext carries codes and names only, sealed to the phone's push key; its event id is a keyed hash that names nothing (`eventIdKeyOf`, `backend/shared/push/dedup.ts`), the same for the same event after the hub restarts, so the Cloud drops a duplicate it relayed.

## Security

The Cloud and the push services see opaque ciphertext, an opaque routing id and an opaque event id; a phone writes only its own target and its own session's presence; the hub posts only to the Cloud its administrator configured ([SECURITY.md](../../SECURITY.md#cloud-server-account-portal-static-mobile-pwa-and-hub-cloudwebrtc), including the PWA's CSP). The agents plugin's routes the phone reaches are the desktop's, behind the same guards (`agents.choose` is `operate`, audited). The phone's only write to a terminal core is `terminal.kill` (`operate`, audited, as the desktop's End): no `terminal.run`, `terminal.rm`, `terminal.label` or layout `doc.set`, and no chat deletion.
