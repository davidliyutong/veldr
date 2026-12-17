# 46 · Remote mode and hublink

[Hublink](../architecture.md#hublink) authenticates remote clients with Noise IK over SSH, WSS or WebRTC. [Publishing](../deployment.md#remote-mode-hublink) is optional. A private hub needs no TCP listener.

## Publishing a hub (both hosts)

SSH reuses host verification, jump hosts and keys. On Linux and macOS, a headless hub retains a private socket for local recovery even with SSH disabled. The built-in hub needs that socket only for SSH. Windows hubs can publish through WSS or the Cloud.

A restricted SSH key may allow only the dial command. Mark the connection as a relay before forwarding bytes so that key cannot authorize itself. Direct socket-owner commands cover pairing and device management only.

A required startup listener must succeed. A failed live change leaves the running hub available for recovery. Changing the direct listener or its TLS files can interrupt connected clients. Cloud sign-in belongs to the normalized server address, including the path. Confirm a disruptive change against the same destination and session state the user saw.

## Pairing and identity

Pin the hub ID and static key together across address changes. The authenticated device key determines identity. **All [paired devices](08-web-access-and-security.md) have full hub access.** Device class affects session replacement and notifications. Revocation closes established sessions on every transport.

Keep handshake capacity available for local recovery and known devices. Unknown keys can request pairing only. Accept code-free requests only when explicitly enabled and only over the private socket or SSH relay. Network endpoints require a short-lived, rate-limited code. Store only hashes in memory so restarting invalidates pending claims.

The first successful claim binds the code to a key. After a disconnect the same key can resume a pending decision, without extending the original deadline. Compare fingerprints on both screens. Keep focus off Approve because Enter could admit the wrong device.

Cloud QR registration requires proof of possession and matching Cloud confirmation before the hub saves a pairing. A provisional key could admit a client during the wait. A rollback could undo a concurrent revocation. Recheck the sign-in and registry before committing. A lost reply can leave the two device lists different. Verify both before retrying.

## Desktop client

Remote windows run the installed UI. Preferences, shortcuts and Web Apps stay local. Workspace operations target the selected hub. Bind [vault proof](30-variable-vault.md) and [inspection](08-web-access-and-security.md#local-layout-delegation) to the original encrypted session. Disable SSH forwarding on the dial connection. Explicit [port forwards](32-browser-and-ports.md) listen on desktop loopback.

A missing catalog can mean data loss. An unreadable entry can hide a conflicting key for an otherwise valid hub. Keep readable entries visible but require a complete catalog before connecting or opening a remote partition. [Cleanup](../deployment.md#remote-resources) belongs to the original registration and must stop if another registration claims the partition.

## The mobile PWA

Browsers cannot implement desktop TLS pinning. Direct [phone connections](53-mobile-pwa.md#sync) require system-trusted WSS. A desktop can pin a self-signed endpoint's public key before HTTP upgrade. Preserve the key on renewal. Reloading the certificate restarts the listener.

## The Cloud

Cloud discovery, signaling and [push delivery](53-mobile-pwa.md#notifications) cannot authorize a hub session. Publish credentials only after saving them and retire them locally before awaiting sign-out. Discard late sign-in replies.

Heartbeat and publication requests can overlap. Change only the directory fields each request supplies and recheck ownership when committing. Omitting an endpoint list preserves it. Sending an empty list clears it.

WebRTC can outlive signaling. Recheck eligibility through leases and close revoked peers independently. A Cloud worker can receive stale frames after waking or miss a close event. The directory assigns each new hub connection a generation so a late close cannot mark its replacement offline. Stopping or shutting down Cloud signaling cancels any in-flight ticket fetch, socket, keepalive, or reconnect timer so late callbacks cannot reschedule a reconnect.

The hub runtime needs a WebRTC helper. Separate credit by session and lane so file transfers cannot starve input on the shared pipe.

## Session liveness and replacement

A sleeping phone can leave abandoned connections. Require an encrypted ping response before replacing that phone's sessions because the first Noise message can be replayed. Desktop keys can have multiple live sessions. Online counts cannot invalidate an operation on another connection.

Probe quiet peers because transports can take minutes to detect loss. Deliver the reason before closing since a DataChannel can discard buffered data.

## Protocol boundaries

[Upgrade together](../deployment.md#upgrading) for hublink protocol 1 and Hub API 4. L2 sessions always require Noise IK; the built-in desktop stdio channel uses L0 and L1 directly without L2. Check capabilities on the connection carrying the operation. Older hubs could silently drop save conditions. Require `save.preconditions` for digest-guarded file writes and all direct index edits because index conditions travel inside the body.

The first read can contain a handshake and later frames. Preserve their order across receiver changes and replay a probed handshake only once. Bound both bytes and queued messages because even an empty frame takes memory.

A peer can send data and finish before the application attaches a listener. Keep the data ahead of the end marker. Cancelling a pending upgrade must also retire the route so a late response cannot reopen the channel.

HTTP directions share a stream. A paused body must still allow reverse credit and cancellation. Preserve chunk order through errors and end markers.

See [security guarantees](../../SECURITY.md#remote-mode-and-hublink) for transport and pairing restrictions.
