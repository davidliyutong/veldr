# 46 · Remote mode and hublink

Remote mode lets desktop apps and phones use a hub that runs elsewhere, a headless `veldr serve` or another computer's desktop app, over hublink: an end-to-end encrypted, multiplexed protocol carried over SSH, an opt-in WSS endpoint, or WebRTC signaled through an optional Cloud. The components are in [architecture.md](../architecture.md), the routes, flags and `remote.*` settings in [reference.md](../reference.md), the wire formats in `backend/shared/proto/hublink`, and the guarantees in [SECURITY.md](../../SECURITY.md).

## Context

People run long-lived hubs on workstations, servers and lab machines, and want to reach them, and a desktop app's built-in hub, from other desktop apps and from phones: without a TCP listener by default, without copying UI preferences to every hub, and without giving collaborators a shell on the hub's account. Constraints from outside the code:

- `client.sock` and `veldr dial` are Unix sockets on Linux and macOS: a Windows hub has no SSH path and publishes over WSS or the Cloud.
- A phone usually has no SSH, and a browser cannot pin a TLS certificate: it reaches a hub over WSS with a certificate the system trusts, or over WebRTC.
- Clients and hubs of different releases meet (AGENTS.md rule 7).
- Noise IK's first handshake message can be replayed.
- TCP notices a vanished peer only after many minutes, and a WebRTC connection never by itself, while a phone locks or changes networks all the time.

## Decisions

### Two halves

Every route, WebSocket endpoint, `/ws` event and setting is owned by the `ui` or the `backend` half ([architecture.md](../architecture.md)). In remote mode the window's local UI half keeps preferences, keybindings and Web Apps, and only `backend`-owned traffic crosses hublink: UI preferences belong to the person's computer, and they change without breaking older remote hubs, which is why `ui` routes stay out of the backend API contract. The UI's static files belong to neither half: the desktop app serves its own to every window, a remote hub's included, so no hub serves pages over hublink.

### Layers

L0 is a transport (Unix socket, WSS, WebRTC DataChannels, memory), L1 the multiplexer with its `control`, `events` and `bulk` lanes, L2 the Noise IK session and its hello. A new transport plugs in at L0 without changing framing, multiplexing or cryptography. The desktop stdio multiplex, remote desktop clients, the hub and the Mobile PWA share one browser-safe HTTP/channel stream bridge (`backend/kernel/hublink/bridge`) and one `bulk` lane classifier (`backend/shared/proto/hublink/lanes.ts`) covering file uploads, downloads, `copy-from` and VS Code proxy transfers; `bulk` streams expand their receive window via existing L1 `CREDIT` frames (preserving wire compatibility with older peers) and propagate `ReadableStream` backpressure directly to `MuxStream.pause()`/`resume()`. The Mobile PWA runs the same L1 modules, pairing contract, and Noise IK kernel (`cryptoCore.ts`, `noiseCore.ts`, `hello.ts`) in the browser, injecting an async WebCrypto `CryptoProvider` over non-extractable X25519 keys.

Both directions of a bridged HTTP request share one stream. Pausing a body must still let reverse-direction credit and cancellation through, or a response can stall behind an unread upload. Body chunks and their end or error markers stay in order.

### Compatibility across releases

- Each protocol version's framing, Noise IK handshake and hello codecs are frozen once released; `spec/vectors/hublink/` pins them, and the hub's, desktop app's, and Mobile PWA's tests run the vectors.
- The hello carries `proto` and `api` version ranges; both sides take the highest common version, and disjoint ranges fail the handshake (`proto_mismatch`, `api_mismatch`) rather than guess.
- New functionality is a hello capability (`forward.stream`, `pairing.request`, `pairing.code`, `vault.proof`, `browser.control`). A session's capabilities are those both sides offer, so a client advertises what it uses and never uses what the hub did not offer.
- Liveness needs no capability: every multiplexer answers PING, which is part of L1 since its first version.
- The `backend` half's surface is a contract: `spec/hub-api/snapshot.json` (`backend/scripts/hub-api.ts --check`, run by `make check`) takes additions but fails a removal or an incompatible change until `HUBLINK_API_VERSION` is raised.
- A pairing offer's parser drops fields it does not know, so later additions to version 2 stay optional.

### No TCP listener by default

Hublink's default path is `<run>/client.sock`, reached by `veldr dial` over SSH, which reuses the users' SSH keys, trust and jump hosts. Rejected: a hub-side TCP listener by default, an exposed port with firewall and NAT setup on every server. The WSS endpoint exists for devices without SSH, opens only when an administrator publishes it, serves nothing before Noise IK (no HTTP route), and never runs `socket-owner` commands.

### Relayed connections never act as the socket's owner

A direct connection to `client.sock` is the hub's account itself and may run `pair` and `devices` only: the administration path, and the owner's recovery when grants lock every administrator out (`veldr pair` re-enables `owner` as an administrator). `veldr dial` always sends `DIAL_RELAY_MAGIC` first, and a relayed connection goes straight to Noise IK. Rejected: letting `dial` speak plain `client.sock`, under which a restricted SSH key (`command="veldr dial --instance X",restrict`) could pair itself as `owner`.

### Publishing a hub (both hosts)

What a hub opens is its administrators' `remote.*` settings, applied as they change, by the same code on `veldr serve` and the desktop app's built-in hub; a flag of `serve` fixes its setting. Rejected: publishing by flags only, or only on `serve`, under which the built-in hub could not be reached by a phone and every change would need a restart.

- Only administrators change these settings, so an operator cannot open a listener.
- A headless hub binds `client.sock` always (its administration and recovery path) and refuses relays while SSH is off; the built-in hub binds it only while SSH is on, which it is not by default.
- Failure behavior: `serve` does not start when what a flag asks for fails, or when a headless hub cannot bind `client.sock`; whatever the settings ask for later, on either host, fails into the status (`GET /api/remote`) and the hub goes on.

### The hublink policy

A device the hub does not know gets a pairing-only session, which takes one pair request and nothing else, according to how it came:

- over SSH (`dial`) or a local connection: while pair requests or pairing codes are on, and a request without a code is taken there, since reaching the socket already took the hub's account or an SSH key an administrator put in `authorized_keys`;
- over the network (WSS, WebRTC), where anyone can connect: only while pairing codes are on, and only with a code;
- otherwise its handshake fails `device_unknown`.

Pairing-only sessions take a bounded share of the session slots, and the network's handshakes have a budget apart from those over `client.sock`, so strangers keep neither paired devices nor `dial` relays out.

### Pairing codes

- An administrator issues a one-time code for a user and a device class; the first device to present it binds it to its Noise static key, and is paired only when the administrator approves after comparing the key's fingerprint on both screens. A code alone grants nothing. Rejected: pairing a phone with `veldr pair --pubkey`, which needs a shell on the hub's host and the phone's key copied there.
- The hub keeps only each code's SHA-256, in memory, compared in constant time; a restart forgets every code. Rejected: keeping codes in the database, since a code lives minutes and kept hashes leave nothing to steal or clean up.
- A code has 50 random bits, enough because wrong codes are limited per remote and per hub, and reaching the hub's limit burns every unclaimed code.
- The offer travels as text, `veldr-pair:<base64url(JSON)>`, in a QR code or copied, and carries the hub's static key, which Noise IK needs before its first message. Rejected: a link to a web page that hands the offer to the app (a page to serve, a browser hop before the app).
- The key fingerprint is computed in plain TypeScript (`pairing.ts`): WebCrypto's digest is asynchronous, and the fingerprint is shown at once.
- When a claim arrives the dialog puts the keyboard on the claim (the device and the fingerprint to compare), never on Approve, so Enter alone lets no device in; Approve, Reject and Get Code that cannot act say why ([52](52-ui-components.md#guards)).

### Cloud QR pairing

A phone signed in to a Cloud account pairs through a short-lived Cloud session: it claims the session with a proof of possession of its key, and an administrator compares the key's fingerprint and confirms on the hub. When the Cloud's confirmation fails the hub rolls back its own `paired_devices` change, so hub and Cloud never disagree about who is paired. Its QR payload is pairing offer version 1.

### WSS direct endpoint

- A phone needs an operator's certificate (Tailscale, ACME): a browser cannot pin one, so the PWA uses only endpoints that carry no pin. Without an operator's certificate the hub serves its own self-signed one, which the desktop app pins by its SPKI hash.
- The self-signed key is kept, and certified again with the same key before the certificate ends, so its pin never changes. Rejected: a new key on every start, which would make every pinned client pair again.
- Bun's TLS server cannot swap its certificate while it listens, so a changed certificate restarts the endpoint on the same port, ending its sessions, and clients reconnect.

### The Cloud

- Optional, with no Cloud URL built into the hub or the PWA: nothing contacts a Cloud until an administrator sets `remote.cloud.url` and signs in.
- The Cloud keeps the directory, leases, signaling, TURN credentials and the push relay; Noise IK and authorization stay end to end between device and hub.
- WebRTC runs in a separate Go/Pion helper (`veldr-rtc`, `native/rtc`) that is only an L0 transport, because the hub's runtime has none (neither Bun nor Node offers `RTCPeerConnection`) and Pion is a complete one in a static program, as quic-go is for the QUIC helper; it starts with the first offer while publishing is on and ends when idle. The helper exchanges per-`(session, lane)` byte credit over stdio so one session's `bulk` transfer cannot stall sibling lanes or other sessions on the shared pipe or grow Pion's SCTP send buffer unboundedly, and the hub adapter preserves structured helper error codes while routing unmatched asynchronous errors without rejecting unrelated pending signaling operations.
- Sessions found through the Cloud hold short leases that the Cloud checks again (account, device, pairing, publication) at every renewal.
- Revocation runs both ways and does not depend on the client's signaling socket: a peer-to-peer session outlives it, so the Cloud tells the hub over the hub's own signaling socket.
- A signaling frame can arrive after its sender has been replaced, even across hibernation. Sending and receiving hub sockets must match the persisted online generation. The in-memory set of closed sockets alone cannot enforce this after wake-up.
- Hub online presence (`hub_directory.online`) is written only by the hub's `HubSignalingDO` using a persisted monotonic connection `generation` and conditional offline writes (`WHERE hub_id = ? AND generation = ?`), with a periodic DO alarm checking active hub sockets to catch lost close events. Rejected: writing `online = 1` in the Worker before forwarding to the DO (which races with a previous socket's close on immediate reconnect) and timing out `online = 1` by `last_seen_at` in the retention cron (connected hubs do not send directory heartbeats, so a healthy long-lived hub would be marked offline).

### Session liveness and replacement

- The hub pings every session's peer and ends a session whose peer misses consecutive probes, so a vanished peer does not hold one of the limited session slots until its transport notices.
- A phone's new session ends that phone's other sessions, before the session limit is checked, so a phone coming back is never kept out by the session it left behind. It does so only once the new session answered a PING, which proves its peer holds the session's keys: a replayed first message must never end a device's session.
- Desktop devices keep their sessions: the desktop app holds one session per hub itself, while other clients of a desktop key (scripts, the end-to-end harness) may open several at once.
- A replaced session gets a GOAWAY with the reason before its transport closes (a DataChannel drops what it still holds when it closes), so a peer still there, another tab, learns why.

### Phones speak the desktop's protocol

The PWA runs hublink as the desktop app does, and its operations are requests and channels on the hub's own routes, behind the same guards; its device class `mobile` admits only a set of operation categories ([08](08-web-access-and-security.md)). Rejected: a phone-specific operation protocol the hub translates, a second protocol and a second authorization path beside the routes.

### Remote port forwarding

The listeners are the desktop app's, on its own loopback ([32](32-browser-and-ports.md)). Each connection is a `forward` stream the hub authorizes as any request (`operate` on the machine and the browser plugin; never a `mobile` device), so a forward the app keeps across reconnects carries nothing the device may no longer reach.

### Remote vault proof

Over hublink the vault's proof and unlock relay ([30](30-variable-vault.md)) use a `verifyKey` derived from each session's Noise handshake hash, and accept only `desktop` devices. Rejected: the desktop app's static key, replayable across hubs, and vault keys sent in clear over hublink.

### Desktop client

- A paired hub's static key is pinned for good; an offer naming the hub under another key fails.
- An SSH address may name the hub's binary by absolute path: a non-interactive SSH `PATH` may lack `/usr/local/bin`, and a macOS desktop app's hub is inside its bundle.
- `ssh` runs with every forwarding off.
- A WSS address with an SPKI pin is checked during the TLS handshake, before any upgrade byte.
- A window whose hub it cannot reach says so in one line under its tab bar, whatever the state (connecting, waiting for approval, revoked, an update needed, a key that changed, disconnected), with what can be done there ([04](04-layout-and-keyboard.md#the-tab-bar)).

### The mobile PWA

Its screens and notifications are [53](53-mobile-pwa.md); its connection:

- The Cloud URL comes from the build (`VITE_CLOUD_API_URL`) or the site's `/config.json`; without one the PWA pairs and connects over WSS only, with no lock-screen notifications (the Cloud relays them).
- It reconnects with backoff for as long as it takes, and stops only on a revocation or a failure that retrying cannot change (an unknown device, another protocol version, another hub key).
- A hidden page keeps its session and does not reconnect while hidden; `pagehide` and `freeze` end the session with a GOAWAY so the hub frees its slot at once. A tab whose session another tab replaced waits until it is shown before reconnecting, rather than taking the session back and forth.
- A hub closes without a word a first message it cannot read, so a closed handshake proves no key change: the phone suggests that the hub's key changed only after several unexplained closes in a row.
- It never resends an operation whose outcome is unknown (an approval, a message, terminal input, a session's choice): the user resends or dismisses it.

## Invariants

- A hublink session's user and device class come only from the paired device its Noise IK key authenticated: never from a header or a flag, never the desktop app's own `admin`, never same-host (`backend/kernel/http/app.ts`).
- Revoking a device or disabling a user ends its open sessions at once, its WebRTC peers included, and a forward stream ends when its user loses `operate` (`HublinkServer` in `backend/kernel/hublink/server.ts`, `HubCloudConnector`).
- The hub's identity is its `hubId` and static key; its name (`remote.name`) identifies nothing.
- L1 and above import only the L0 `Transport` interface (`scripts/check.sh`); the modules the PWA imports (`frame.ts`, `mux.ts`, `transport.ts`, `lanes.ts`, `bridgewire.ts`, `streamport.ts`, `liveness.ts`, `cryptoCore.ts`, `noiseCore.ts`, `hello.ts`, `pairing.ts`, `pairing/offer.ts`, and `backend/kernel/hublink/bridge`) use no Node API.
- Every route, WebSocket endpoint, event and setting declares its owner, every `ui` setting is `scope: 'app'`, and UI-side modules import no backend internals (`backend/scripts/ownership.ts`).
- The `remote.*` settings and the remote and Cloud routes are an administrator's, refused to `mobile` devices.

## Security

[SECURITY.md](../../SECURITY.md) ("Remote mode and hublink", "Cloud server, Account Portal, Static Mobile PWA and Hub Cloud/WebRTC") holds the guarantees: file and socket modes, session and handshake bounds, the pairing code's limits, Cloud credentials and revocation. `operate` on the hub's own machine amounts to the hub's account, since a terminal there reaches `client.sock` and `settings.json`.
