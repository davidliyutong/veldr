# 46 · Remote mode and hublink

[Hublink](../architecture.md#hublink) authenticates remote clients with Noise IK over SSH, WSS or WebRTC. [Publishing](../deployment.md#remote-mode-hublink) is optional. A private hub needs no TCP listener.

## Publishing a hub (both hosts)

SSH reuses host verification, jump hosts and keys. On Linux and macOS, a headless hub retains a private socket for local recovery even with SSH disabled. The built-in hub needs that socket only for SSH. Windows hubs can publish through WSS or the Cloud.

A restricted SSH key may allow only the dial command. Mark the connection as a relay before forwarding bytes so that key cannot authorize itself. The unrelayed socket owner can pair and manage devices. On a headless hub it can also manage Cloud login, publication and temporary directory pairing. This lets a server without a display bootstrap from its console while SSH and WSS are disabled.

A required startup listener must succeed. Configure admission policy before binding listeners so early peers never hit `not_published`, and serialize listener changes per listener generation. A failed live change leaves the running hub available for recovery; on workspace restart an unreadable operator certificate preserves a still-live native WSS listener instead of withdrawing it, and an unexpected accept-loop exit reports `listenerClosed` so the workspace clears status and reconciles Cloud endpoints. Changing the direct listener or its TLS files can interrupt connected clients. Cloud sign-in belongs to the normalized server address, including the path. Confirm a disruptive change against the same destination and session state the user saw.

## Pairing and identity

Pin the hub ID and static key together across address changes. The authenticated device key determines identity. **All [paired devices](08-web-access-and-security.md) have full hub access.** Device class affects session replacement and notifications. Revocation closes established sessions on every transport.

Keep handshake capacity available for local recovery and known devices. Unknown keys can request pairing only. Accept code-free requests only when explicitly enabled and only over the private socket or SSH relay. Network endpoints require a short-lived, rate-limited code. Store only hashes in memory so restarting invalidates pending claims.

The first successful claim binds the code to a key. After a disconnect the same key can resume a pending decision, without extending the original deadline. Compare fingerprints on both screens. Keep focus off Approve because Enter could admit the wrong device.

Cloud QR registration requires proof of possession and matching Cloud confirmation before the hub saves a pairing. A provisional key could admit a client during the wait. A rollback could undo a concurrent revocation. Recheck the sign-in and registry before committing. A lost reply can leave the two device lists different. Verify both before retrying.

## Desktop client

Remote windows run the installed UI. Preferences, shortcuts and Web Apps stay local. Workspace operations target the selected hub. Bind [vault proof](30-variable-vault.md) and [inspection](08-web-access-and-security.md#local-layout-delegation) to the original encrypted session. Disable SSH forwarding on the dial connection. Explicit [port forwards](32-browser-and-ports.md) listen on desktop loopback.

A missing catalog can mean data loss. An unreadable entry can hide a conflicting key for an otherwise valid hub. Keep readable entries visible but require a complete catalog before connecting or opening a remote partition. [Cleanup](../deployment.md#remote-resources) belongs to the original registration and must stop if another registration claims the partition.

Keep a Cloud route separate from a direct route even to the same hub. The local catalog ID selects a partition and a connection. Derive it for Cloud from the normalized service URL, account and hub ID. The RTC address carries the actual hub ID even when the connection uses WSS. Never send a local partition ID to the directory as a hub ID.

The desktop binds one Cloud account. The main process seals the client session and each Cloud pairing’s device key with system safe storage in the desktop profile. Neither the renderer nor the hub catalog receives a bearer token. The built-in publisher uses a separate registration for the same account. Registering the built-in hub is explicit. The shell passes only the hub registration over private stdio. Signing out retires the old connections. Preserve inactive pairings for a return to that account.

## The mobile PWA

Browsers cannot implement desktop TLS pinning. Direct [phone connections](53-mobile-pwa.md#sync) require system-trusted WSS. A desktop can pin a self-signed endpoint's public key before HTTP upgrade. Preserve the key on renewal. Reloading the certificate restarts the listener.

## The Cloud

Cloud discovery, signaling and [push delivery](53-mobile-pwa.md#notifications) cannot authorize a hub session. Publish credentials only after saving them and retire them locally before awaiting sign-out. Discard late sign-in replies.

A device code signs the user in. A headless publisher needs to survive a longer outage than a user session. Keep a separately revocable registration for that hub in private storage and exchange it for short-lived service credentials. The Noise private key stays local.

The directory supplies a candidate hub ID and key. A Cloud device ID selects leases and push routes. Only the Noise key identifies a paired device to the hub. Deleting a Cloud entry uses its confirmed session ID to avoid revoking a later pairing of the same key. Open a short pairing window on the hub, compare both key fingerprints on the two trusted screens and approve locally. Neither a directory record nor a Cloud receipt proves the identity of a new peer. A phone can also obtain the key from a QR code shown by the hub. Bind the claim and receipt to the same account, challenge, hub, device and session. Verify the pin with Noise and check the authenticated hub ID before opening a workspace.

Within a Cloud route, try trusted WSS endpoints in priority order before WebRTC. Transport loss can change the route. Rejection of the identity or protocol ends the attempt. Direct routes never initiate Cloud discovery. Revoking a pairing affects only that hub, even when a phone reuses a device key across hubs. For self-revocation, queue the authenticated reason before cancelling the caller’s streams. A client processing a stream close first cannot tell whether the request succeeded. A lost acknowledgement is an unknown outcome, so distinguish a local removal from a confirmed revocation.

Heartbeat and publication requests can overlap. Change only the directory fields each request supplies and recheck ownership when committing. Omitting an endpoint list preserves it. Sending an empty list clears it.

WebRTC can outlive signaling. Recheck eligibility through leases and close revoked peers independently. A Cloud worker can receive stale frames after waking or miss a close event. The directory assigns each new hub connection a generation so a late close cannot mark its replacement offline. Stopping or shutting down Cloud signaling cancels any in-flight ticket fetch, socket, keepalive, or reconnect timer so late callbacks cannot reschedule a reconnect.

The [Rust core](42-typescript-backend.md) links the same WebRTC, Noise IK and L1 implementation that Electron loads through its native addon. The desktop keeps background sessions when its windows close. System OpenSSH handles the outer SSH encryption. WSS uses rustls and WebSocket framing at both native endpoints. Each transport still requires Noise device authentication. Only an authenticated, audited grant can attach a native port relay.

Gather ICE candidates from every local address because only some have a route to the Internet, and never let a name lookup or a silent server hold up a session that can connect directly. The desktop app and the hub reach TURN servers over UDP and plain TCP. They report `turns:` and `stuns:` URLs as unsupported, because the RTC transport verifies pinned Ed25519 keys only and has no public certificate authorities. A plain TCP relay exposes the same metadata as a UDP one: DTLS and Noise still protect the content.

## Session liveness and replacement

A sleeping phone can leave abandoned connections. Require an encrypted ping response before replacing that phone's sessions because the first Noise message can be replayed. When Rust disconnects a replaced or revoked session, it notifies the workspace immediately so the workspace never holds a duplicate live session that suppresses push notifications. Desktop keys can have multiple live sessions. Online counts cannot invalidate an operation on another connection.

Probe quiet peers because transports can take minutes to detect loss. Deliver the reason before closing since a DataChannel can discard buffered data.

## Protocol boundaries

[Upgrade together](../deployment.md#upgrading) for hublink protocol 1 and Hub API 7. L2 sessions require Noise IK. Built-in desktop stdio uses L0 and L1 directly. Check capabilities on the connection carrying the operation. Require `save.preconditions` for digest-guarded file writes and all direct index edits because index conditions travel inside the body. A conditional file save that can recreate a missing path also requires `save.recreate`. A capability describes the compiled protocol. A [plugin’s availability](27-plugins.md#hub-plugin-lifetimes) can change on that same connection.

A private management prefix is valid only on a direct same-user socket. A relay always enters Noise. The native listener keeps the last published policy through workspace replacement, refreshes advertised capabilities when the plugin catalog changes, and retains sessions authenticated as a workspace exits so the replacement workspace receives them (including re-adopting restored RTC sessions into Cloud tracking). It can authenticate a known device and respond to keepalive probes during that gap. Pairing approval and new business streams require a live workspace.

The first read can contain a handshake and later frames. Preserve their order across receiver changes and replay a probed handshake only once. Bound both bytes and queued messages because even an empty frame takes memory. Apply backpressure at a full byte-stream or WebSocket input queue. Return the transport credit when handing a frame to its next bounded owner. Keeping it with retained payload slices can stall unrelated channels and fragmented messages. Charge pending stream opens and session messages to the session until the application takes them. Cancelling a stream can free an active slot while its opening payload still awaits delivery.

A peer can send data and finish before the application attaches a listener. Keep the data ahead of the end marker. Cancelling a pending upgrade must also retire the route so a late response cannot reopen the channel.

On a shared pipe, poll incoming control between bulk bursts and bound what gets ahead of a terminal reply in the socket. WebRTC has a separate control channel but the channels share one SCTP association. Limit its send queue and return bulk credit promptly so packet loss does not leave the sender waiting for a large batch.

HTTP directions share a stream. A paused body must still allow reverse credit and cancellation. Preserve chunk order through errors and end markers, and cancel an incomplete native download on workspace loss so the client does not hang.

See [security guarantees](../../SECURITY.md#remote-mode-and-hublink) for transport and pairing restrictions.
