# 53 · Mobile PWA

A [paired phone](08-web-access-and-security.md) has full control of the hub and its machines. The mobile interface presents a subset of operations.

The phone and desktop share the [plugin state reader](../../packages/client-core/src/plugins.ts). A live update can arrive before the initial read finishes. Accept only newer revisions from the connected hub and boot. Show chat costs only once the hub reports pricing active.

## Navigation

The phone reads [shared layout](04-layout-and-keyboard.md) for session grouping and notification muting. Its own saved page determines which session opens, independently of every desktop's active tab.

Keep the navigation stack in browser history so Back dismisses one layer, including selection. While Back is in flight, apply new destinations to the requested stack before committing them to history.

A phone can reach one hub directly and through Cloud accounts. Scope routes to both account and hub. Start a new history branch on a hub switch because session and machine IDs can repeat. Show the hub fingerprint to distinguish identical names.

### Pairing and saved state

The phone and desktop share [directory pairing and transport selection](46-remote-mode.md#the-cloud). A phone can also scan the hub’s QR code. Removing a pairing, direct or through the Cloud, asks the hub to revoke this phone: a direct one deletes the device the hub lists under the phone's key, and a hub that no longer knows the key has nothing left to revoke. A pairing removed only on the phone would leave a device with full access at the hub, which nobody looks for any more. If the hub does not confirm, keep the record until an explicit local removal or a successful retry. A short separate connection for removal leaves the active workspace alone.

Concurrent tabs must use the first key stored for their scope. Direct pairing verifies the pinned hub key through Noise. Bind Cloud confirmation to the original account, challenge, session, hub, device and push key. Recheck key ownership and pairing in the IndexedDB transaction that installs the result. Late approval cannot restore a removed pairing.

A replacement pairing starts a new local generation even with the same keys. Renames and push route changes preserve it. Retain existing drafts across upgrades within their original pairing. Leaving a hub ends live input immediately. If a session or page record disagrees with its storage key, preserve the entire pairing. Clear drafts, including unopened ones, only after the removal transaction confirms which pairing left.

## Selecting rows

A long press on a control belongs to that control. Opening a row menu must never interrupt approval. Require a hold or accessible confirmation dialog bound to the actual prompt and option shown. Agents can reuse request IDs. A disappearing option cannot authorize another choice.

Exclude pending decisions from selection. Keep batch actions, archive Undo and pending clipboard reads on the original connection.

## Sync

Local pairing must work while Cloud discovery stalls. Bound configuration and credentialed reads through the end of the body. Refuse credentialed redirects and discard late results after sign-out, even on return to the same account.

Keep a hidden connection for quick app switches and probe it on return. Freezing or leaving cancels pending handshakes and releases the session. Late results cannot displace a resumed connection. Retry transient failures while visible and online. A [displaced tab](46-remote-mode.md#session-liveness-and-replacement) waits until shown to avoid evicting its replacement. A dropped handshake alone cannot prove a key change.

Subscribe before reading a snapshot so no update falls between them. Reconcile [chat revisions](37-agent-chats.md#the-hub-and-the-page) per machine and connection. A gap blocks approval lookups and notifications until resolved. Confirm unversioned changes by reading again. Drop quick approvals on disconnect and recheck blocked chats on return because the question may have changed. Leaving a chat page while a command awaits acknowledgement detaches the view from future events without detaching the hub subscription until the command settles; returning opens a fresh subscription rather than reusing the draining one.

Passive reads leave stopped [terminal cores](21-terminal-core.md) and chat hosts alone. Only the latest reader can release a shared watch. Temporary downtime preserves machine identity. Removal or retargeting clears cached sessions before a reused ID can expose them.

### Unknown outcomes

Retire old queues before notifying listeners because a listener can install a replacement synchronously. Discard unsent work. After dispatch, cancellation or a lost reply leaves the outcome uncertain. A matching acknowledgement, journal entry or queued prompt proves acceptance only. Missing evidence cannot establish rejection.

Never resend automatically. A confirmed retry reserves the reviewed record atomically across tabs. Restore it on failure before dispatch. Preserve a durable review for another uncertain result. A crash can leave a marker requiring manual verification. Independent sends on other devices remain possible.

Merge only local changes. Undo can restore only that page's committed removals. Keep unsaved reviews in memory on storage failure. The [retry window](../deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare) starts at disconnection and survives Undo. Expiry strips payloads on the next storage access. Invalid or future timestamps and replacement pairings prevent replay.

## Visual design

Follow the shared [UI kit](52-ui-components.md) and [touch sizes](24-design-tokens.md#sizes-for-a-pointer-and-for-a-finger) even with a pointer attached. Expose actions without hover and teach gestures before first use.

### The whole screen and the keyboard

On iOS the keyboard can shrink only the visual viewport. Anchor pages and backdrops there, respect safe areas in both orientations and size fields to prevent automatic zoom. An opaque top bar avoids status bar blur. Home Screen installation captures status bar settings and uses storage separate from Safari. Reinstallation can require pairing again.

## Terminals

A resize affects every viewer. Even repeating old dimensions can take control back. Follow the cursor and zoom locally until the user chooses **Fit to phone**. Reattach for more history because a passive history read can scroll herdr-core's alternate screen for everyone. Terminal input, resize, focus and unsubscribe bind to the active stream ID and drain in order on the terminal queue so restoring size on exit completes before detach, a quick re-entry attaches only after the prior stream finishes detaching, and stale calls from an older stream cannot affect its replacement.

The phone requests a short history with the same [checkpoint protocol](22-terminal-protocol.md) as the desktop. The node trims a private copy so other viewers retain their history. A transport change resumes only a complete emulator.

Use the [terminal encoder](26-web-terminals.md) to respect application modes. Commit composition once and clear the field so autocorrection cannot revise sent bytes. Never queue disconnected input or persist terminal bytes and previews for review. Even a short preview can contain a password.

### The agent's preview

Keep the [transcript](35-agent-native-view.md) from covering an active typing session. Fold it temporarily for terminal questions. Isolate long polls from commands. Within one pairing a reconnect can resume the transcript cursor, but the previous connection's session choices need refreshing.

## Notifications

Lock-screen delivery requires [Cloud pairing](46-remote-mode.md#the-cloud). Confirm the phone's push key over authenticated Noise because the pairing proof omits it. The hub encrypts payloads and uses keyed event IDs for deduplication. The relay sees delivery metadata. The Service Worker needs local decryption and language settings even without an open page. If decryption fails, it can still show a generic reminder.

Observe agents while phones are offline. Honor layout mutes but allow alerts for sessions without panes. If the layout is unreadable, prefer an extra alert over a missed decision.

Hold suppressed pushes briefly because iOS can suspend a page before its visibility update leaves. Track desktop activity separately for the same user: while they are at the desktop, their phones' notifications wait. Interacting with the app drops what had happened by then, since the app shows it, and only a long time without interaction, a locked screen or a closed desktop sends the rest. The accepted cost is that an agent blocked while its user was busy elsewhere in the app does not reach the phone. Input in other apps shows only that the user is at the computer, so it postpones and drops nothing. The wait is longer while the app is in front, because reading needs no input; focus alone never counts, or an unlocked computer left behind would silence the phone. Recheck outstanding requests, read positions, mutes and pairing before release. A failed relay can go stale, so never retry it.

Several hubs can share one browser subscription. Preserve other routes when removing a pairing and protect newer registrations from late cleanup. Rotate a shared subscription if the removed hub could not be reached. **Forgetting a hub on this phone only, when the hub did not confirm revocation, leaves its device registration active at the hub.**
