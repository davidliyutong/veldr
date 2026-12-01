# 46 · Remote mode and hublink

## Context

In all-in-one mode the desktop app runs a built-in hub over stdio and a browser connects to a single `veldr serve` hub behind a reverse proxy. Users also run long-lived hubs on remote workstations, servers or lab boxes and want to connect to them from the desktop app (and later mobile clients) without exposing a TCP listener on the remote host, duplicating UI preferences on every backend, or giving non-owner collaborators shell access to the hub account.

Remote mode splits the hub's responsibilities into a **UI half** (`ui`) and a **backend half** (`backend`), and connects clients to remote backend hubs over **hublink** — a layered, end-to-end encrypted multiplexed protocol carried over SSH (`veldr dial`), over the hub's opt-in WSS direct endpoint (`veldr serve --wss-listen`), and designed to run unchanged over WebRTC.

## Goals / non-goals

- Split every HTTP route, WebSocket endpoint, `/ws` event and setting into `owner: 'ui'` or `owner: 'backend'`, verified at build/check time.
- Connect clients to a remote hub over a Unix domain socket (`client.sock`, mode `0600`, Linux and macOS only) reached via `veldr dial [--instance NAME]` over SSH, with zero TCP listeners required on the hub host.
- Authenticate and encrypt every hublink session end to end with `Noise_IK_25519_ChaChaPoly_BLAKE2s`, pinning each hub's stable random `hubId` and X25519 static public key.
- Enforce strict separation between `socket-owner` local administration (`pair` and `devices` only) and relayed `dial` connections (`DIAL_RELAY_MAGIC`), which never gain `socket-owner` privileges.
- Map each paired device to an explicit user and `device_class` (`desktop` or `mobile`), enforce tag-based grants and device-class restrictions on every request, channel and forward stream, and disconnect active sessions immediately on revocation or user disablement.
- Support non-owner collaborators over restricted SSH keys (`command="veldr dial --instance X",restrict`) via pairing-only mode (`mode: 'pairing'`), plus local owner admin recovery via `veldr pair`.
- Support remote port forwarding (`forward.stream` on the `bulk` lane) and remote Variable Vault biometric proof/unlock using a session-derived `verifyKey`.
- Freeze the `backend` API surface as a machine-readable contract snapshot (`spec/hub-api/snapshot.json`) checked by `make check`.
- Let paired devices on the network, the mobile PWA among them, reach a headless hub over an explicitly enabled WSS direct endpoint, speaking the same hublink session layer as the desktop app.

Non-goals: a TCP listener by default; pairing Windows hubs as remote SSH backends (`client.sock` and `dial`/`pair`/`devices` are Linux and macOS only); putting `ui`-owned routes or local preferences into the cross-version backend contract; a separate operation protocol for phones.

## Design

### Two halves and two modes

Every hub route, WebSocket endpoint, event type and setting belongs to one half (`backend/kernel/ownership.ts`):

- **UI half (`ui`)**: static web UI assets, `/api/ui/config`, local UI preferences (`/api/ui/settings`, always `scope: 'app'`), `/api/keybindings`, `/api/web-apps`, `/api/ui/ws`, and local realtime speech dictation (`/api/p/ai/speech/ws`).
- **Backend half (`backend`)**: machines and nodes, `/api/v1/term`, `/api/p/chat/ws`, `/m/{id}/gui/{win}/ws`, `/m/{id}/code/`, files, git, search, monitor, browser/forwards, Variable Vault, AI providers and assistant, authorization (`/api/access/*`), paired devices (`/api/devices`), `/api/backend/config`, `/api/backend/settings`, and `/ws`.

In **all-in-one mode** one hub serves both halves (a browser against `veldr serve`, or the desktop app against its built-in `veldr desktop` hub). In **remote mode** the client's local UI half serves preferences, keybindings and Web Apps, while all `backend`-owned requests, WebSocket channels and port forwards travel over a hublink session to the remote backend hub.

`backend/scripts/ownership.ts` (run by `make check`) verifies bidirectionally that every live route, WebSocket endpoint, event and setting declares an explicit `owner`, that every `ui` setting has `scope: 'app'`, and that UI-side modules never import backend internals (`kernel/machines/`, `kernel/access/`, `kernel/devices/`, `kernel/hublink/`, `features/`, `machine/`, `shared/store/`).

### Hublink layering (`backend/shared/proto/hublink/`)

Hublink is divided into three layers so new transports plug in without changing framing, multiplexing or cryptography:

- **L0 (`transport.ts`, `socket.ts`, `memory.ts`)**: `Transport` interface exposing either a single byte pipe (framed and scheduled by priority) or three ordered lanes (`control`, `events`, `bulk`) with `bufferedAmount` backpressure and optional `drain` events. `socket.ts` adapts Unix domain sockets (`client.sock`) and distinguishes direct connections from `dial`-relayed connections prefixed by `DIAL_RELAY_MAGIC`.
- **L1 (`frame.ts`, `mux.ts`)**: stream multiplexer over L0. Frames (including AEAD tag) are capped at 65 535 bytes with `more` fragmentation; messages are capped at 64 MiB; per-session reassembly and receive buffers are bounded (`overflow` closes an offending stream). Each HTTP request, WebSocket channel or port forward is one non-reused stream id: normal requests use `control` both ways, uploads/downloads put bulk payloads on `bulk`, channels send client→hub on `control` and hub→client on `events`, and port forwards use `bulk` both ways. Control frames (cancel, cumulative credit updates, ping, close) use `control`. On single-pipe transports the scheduler drains `control > events > bulk` with round-robin fairness within a lane.
- **L2 (`crypto.ts`, `noise.ts`, `hello.ts`, `session.ts`)**: `Noise_IK_25519_ChaChaPoly_BLAKE2s` implemented with `node:crypto` (X25519, ChaCha20-Poly1305, BLAKE2s). Handshake payloads carry `{proto: {min, max}, api: {min, max}, caps, build}` (`hello.ts`). Both sides negotiate the highest common `proto` and `api` version (`proto_mismatch` / `api_mismatch` when disjoint) and derive an independent CipherState per lane and direction from the handshake hash, plus `deriveSessionVerifyKey(handshakeHash)` for Variable Vault proof/unlock.

`scripts/check.sh` enforces that L1+ modules import only the L0 `Transport` interface and never transport implementations. Frozen wire vectors live in `spec/vectors/hublink/` and are verified by both backend and desktop suites.

### Hub identity, `paired_devices` and `client.sock` (`backend/kernel/devices/`, `backend/kernel/hublink/`)

- **Hub identity (`backend/kernel/devices/identity.ts`)**: on first start the hub generates a random 32-hex DNS-safe `hubId` and an X25519 static keypair and persists them atomically to `<data>/hub-identity.json` (mode `0600`, refusing symlinks and keypair mismatches).
- **Paired devices (`backend/kernel/devices/store.ts`, `index.ts`, `routes.ts`)**: stored in table `paired_devices (id, pubkey, name, user, device_class, created_at, last_seen)` inside `hub-<host>[-<id>].db` ([38](38-sqlite-state.md)), capped at 32 devices. Each device maps to a user (default `owner` admin for `socket-owner` pairing) and a `device_class` (`desktop` or `mobile`). Admin HTTP routes `GET /api/devices` and `DELETE /api/devices/:did` (`owner: 'backend'`) list devices and revoke them; revoking a device deletes its row immediately, records its pubkey in a bounded in-memory recently-revoked ring so reconnects receive `device_revoked`, and synchronously tears down all active hublink sessions for that device.
- **`client.sock` (`backend/kernel/hublink/server.ts`, `socket-owner.ts`)**: `veldr serve` listens on `<run>/client.sock` (mode `0600`, inside the `0700` host-local runtime directory from [40](40-shared-homes.md); short path under `/tmp` if needed; Linux and macOS only).
  - **Direct local connections** (no `DIAL_RELAY_MAGIC`) may invoke `socket-owner` commands strictly scoped to `pair` and `devices` (`list`, `revoke`). Any other operation is rejected (`forbidden`) and audited (`denied.socket_owner`).
  - **Relayed connections** prefixed with `DIAL_RELAY_MAGIC` (from `veldr dial`) are handed straight to Noise IK and can never execute `socket-owner` commands.
- **CLI commands (`backend/hosts/bun/remote-cli.ts`)**:
  - `veldr dial [--instance NAME]`: connects to `<run>/client.sock`, writes `DIAL_RELAY_MAGIC`, and pipes stdin/stdout bidirectionally. Exits `3` (`hub_not_running`) when no hub is listening, `4` (`unsupported_platform`) on Windows, `2` on usage errors.
  - `veldr pair [--instance NAME] [--pubkey KEY --name NAME [--user USER] [--device-class desktop|mobile]]` (or JSON on stdin): registers a device via `socket-owner`, returning `{hubId, pubkey, device}`. When pairing for `owner`, also restores `owner` as an enabled admin in `access_users` / `access_grants` (owner admin recovery).
  - `veldr devices [--instance NAME] [list | revoke <id>] [--json]`: lists or revokes paired devices via `socket-owner`.
- **Sessions and auditing (`backend/kernel/hublink/server.ts`, `bridge.ts`)**: the hub allows at most 8 concurrent hublink sessions, with per-session limits on concurrent HTTP requests (64), WebSocket channels (32), forward streams (128) and reassembly memory (16 MiB). Requests and channels dispatch through the hub's regular router and guards (`backend/kernel/http/app.ts`, `guard.ts`) with `Peer.user` and `Peer.deviceClass` taken strictly from `paired_devices` (ignoring proxy identity headers, `sameHost: false`, never `client: 'desktop'`). Every `device.pair`, `device.revoke`, `hublink.session_open` and `hublink.session_close` event is audited with subject, device id, transport and desktop build.

### WSS direct endpoint (`backend/kernel/hublink/wss.ts`)

`veldr serve --wss-listen <host:port>` (off by default; the host is always written out, `0.0.0.0:8443` or `[::]:8443` for every interface, port `0` a free one) starts a TLS WebSocket listener whose only path, `/hublink`, upgrades to a single-pipe L0 transport (`kind: 'wss'`, `backend/shared/proto/hublink-transports/wss.ts`). Each connection goes to the hublink server as a relayed `client.sock` connection does: Noise IK is required, `socket-owner` never runs, an unknown device gets the pairing-only mode, and the session limits above apply; the listener takes at most 16 connections, handshaking or not. No HTTP route is served on the port (anything else is `404`).

- **Certificate**: `--wss-cert` and `--wss-key` (PEM; both or neither) name a certificate the clients trust, which a browser needs (the mobile PWA verifies it as the system's). Without them the hub serves its own self-signed ECDSA P-256 certificate, kept with its key in `<data>/hub-wss.json` (mode `0600`) and certified again with the same key 30 days before its 365 days end, so its SPKI pin does not change; clients that cannot use the system's trust (the desktop app, a QR code) pin it as `sha256/<base64>`.
- **Startup**: the endpoint binds after `client.sock` and before any machine connects; a bad address, a missing key or a taken port stops the hub. The log and the `--parent-stdio` ready line (`"wss": {"url", "spkiPin"}`) give the URL and the pin.

### The mobile PWA (`mobile/src/transport`, `mobile/src/ops`)

The phone uses the same session layer as the desktop app: over the WSS endpoint it runs Noise IK with its non-extractable WebCrypto X25519 key and the hub key it pinned when pairing (`noiseIk.ts`), then hublink's L1 multiplexer — the very `frame.ts` and `mux.ts` the hub runs, which use no Node API — as the initiator (`hublink.ts`). Its operations are requests and channels of the stream bridge (`bridge.ts`, the wire format of `backend/kernel/hublink/bridge.ts`) on the hub's own routes, so the hub serves them as it serves the desktop, behind its guards, the device's class `mobile` admitting only the attention, chat and terminal operations (`MOBILE_OPERATIONS_V1`, [08](08-web-access-and-security.md)):

- the attention inbox: `GET /api/p/chat/states`, the chat states on `/ws`, `POST /api/m/{id}/p/chat/seen`;
- chats: `GET /api/m/{id}/p/chat/chats` and `…/events`, and on `/api/p/chat/ws` `attach`, `command` `prompt`, and `permission` with the request's allow or reject option;
- terminals: on `/api/v1/term` `sub`, `call terminal.list`, `attach`, input frames, `resize` and `detach`, output acknowledged as drawn.

`mobile/src/ops/hubLink.ts` maps the versioned operation set onto them; `client.ts` keeps its bounded control and terminal queues (with a bounded number of operations in flight each) and never resends an approval, a chat message or terminal input whose outcome is unknown — after the session dropped, or when the hub answers a command `lost`.

### Restricted SSH pairing and owner recovery (P6)

To grant a non-owner collaborator access without shell privileges on the hub account, an admin adds their SSH public key to the hub account's `authorized_keys` with:

```text
command="veldr dial --instance X",restrict ssh-ed25519 AAAA...
```

When an unknown device connects through `dial`, the Noise IK handshake authenticates the device's static public key and enters `mode: 'pairing'`. A pairing-only session has a 30 s idle timeout and accepts **only** a single `pair_request` message bound to the Noise-authenticated peer public key; every normal HTTP route, channel and forward stream is rejected (`pairing_only`). Submitting `pair_request` calls `Access.submitPairRequest` (max 16 active entries, 24-hour TTL; re-submissions cannot extend expiry). When an `admin` on a `desktop` device approves the request via `POST /api/access/pair-requests/{rid}/approve` with a target user, `PairedDevices.wireAccessApproval` atomically inserts the device into `paired_devices` and audits `device.pair`, after which the device's next Noise IK handshake opens a normal session mapped to that user.

If grants or users are misconfigured and lock out all remote admins, the host account owner recovers by running `veldr pair` locally (or over full SSH) through `client.sock`, which re-enables `owner` with a global `admin` grant and pairs an admin device.

### Remote port forwarding (`backend/kernel/hublink/forward.ts`)

Hublink advertises capability `forward.stream` in Noise `hello`. When a remote desktop client opens a `forward` stream on the `bulk` lane with `{m, port}`, the hub checks that `plugins.browser.enabled` is on, that the mapped user has at least `operate` on `machine:<m>` and `plugin:browser`, and that the device's class permits `forward` (refusing `mobile` with `device_class_denied`). It then opens a `dial` stream to the target machine's node (`browser` plugin protocol, loopback only on the machine) and pipes bytes bidirectionally over the `bulk` stream with flow control and instant abort on session close, device revocation or user disablement.

### Remote Variable Vault proof and unlock (`backend/features/vault/`)

Remote desktop sessions reuse the Variable Vault's desktop proof and unlock relay mechanism ([30](30-variable-vault.md)), replacing the stdio launch key with the per-session `verifyKey` derived from the Noise IK handshake hash (`deriveSessionVerifyKey`). Nonces issued over a hublink session are bound to that session's `verifyKey`, and proof/relay verification accepts only `desktop`-class paired devices presenting a valid proof or relay under their own session's `verifyKey` and matching purpose. Vectors live under `sessionDerived` in `spec/vectors/vault-unlock/relay.json`.

### Backend API contract (`backend/scripts/hub-api.ts`, `spec/hub-api/snapshot.json`)

The `backend` half is a versioned contract (`HUBLINK_API_VERSION`). `backend/scripts/hub-api.ts` composes a live hub and snapshots:

- `schemaVersion`, `api`, `proto`, and advertised hublink `capabilities`;
- every `backend`-owned HTTP route (method + path, excluding `ui`-owned routes);
- code-server proxy paths (`/m/:id/code`, `/m/:id/code/*`);
- `/api/v1/term`, `/api/p/chat/ws`, `/m/:id/gui/:win/ws`, `hublinkForward`, and all `backend`-owned `/ws` event types with their directions and fields;
- all backend `Fail` error codes.

`scripts/check.sh` runs `bun scripts/hub-api.ts --check`. Adding endpoints, events, capabilities or error codes requires regenerating `spec/hub-api/snapshot.json` (`--write`); removing or incompatibly modifying an existing route, proxy, event or error code fails the check unless `HUBLINK_API_VERSION` is bumped.

## Alternatives considered

- **Running hublink over a hub-side TCP listener by default**: exposes a network port on servers and complicates firewall/NAT setups; `client.sock` over SSH reuses the user's existing SSH trust, keys and jump hosts with zero listening TCP sockets. The WSS endpoint exists for devices without SSH (phones) and only when the operator turns it on; it serves nothing before Noise IK.
- **A phone-specific operation protocol (JSON operations after the handshake) that the hub translates**: a second protocol and a second authorization path beside the routes; the phone instead speaks the desktop's session layer and the hub's own routes, gated by device class in one place.
- **A new self-signed key on every start**: every pinned client would have to pair again; the key is kept and certified again instead.
- **Letting `veldr dial` speak plain `client.sock` without `DIAL_RELAY_MAGIC`**: a restricted SSH key running `veldr dial` would inherit `socket-owner` privileges and could pair itself as `owner` admin; prepending `DIAL_RELAY_MAGIC` unconditionally in `dial` makes privilege separation structural.
- **Reusing the desktop app's static `verifyKey` or passing cleartext vault keys over hublink**: a single static key across remote hubs would allow cross-hub replay; deriving `verifyKey` from each Noise IK handshake hash binds proofs and relays strictly to one authenticated session.
- **Putting `ui` routes into the backend API contract**: local UI preferences and Web Apps belong to the client's local UI half and should evolve without breaking older remote backends.

## Failure modes

- **No hub running on the target host**: `veldr dial`, `pair` and `devices` exit `3` with JSON `{"error":"hub_not_running"}` on stderr.
- **Unsupported platform (Windows)**: `veldr dial`, `pair` and `devices` exit `4` with `{"error":"unsupported_platform"}`.
- **Unknown device**: rejected with `device_unknown` when pairing is disabled, or placed in `mode: 'pairing'` (30 s idle timeout; normal streams rejected with `pairing_only`; submitting past the 16-entry cap returns `pair_requests_full`).
- **Revoked device**: active sessions disconnect immediately on `DELETE /api/devices/{did}` or `veldr devices revoke`; subsequent handshakes fail with `device_revoked` (while cached in the in-memory revocation ring, else `device_unknown`).
- **Disabled user**: disabling a user in `access_users` immediately closes their open hublink sessions and `/ws` connections and denies new handshakes.
- **Version mismatch**: disjoint `proto` or `api` version ranges in Noise `hello` close the handshake with `proto_mismatch` or `api_mismatch`.
- **Capacity exceeded**: opening a 9th concurrent session fails with `max_sessions`; exceeding per-session concurrent request (64), channel (32), forward (128) or reassembly (16 MiB) caps cancels the excess stream (`too_many_requests`, `too_many_channels`, `too_many_forwards` or `overflow`); pairing past 32 devices fails `400 limit_exceeded`.
- **Disallowed device class or grant**: `mobile` devices requesting anything outside the mobile set ([08](08-web-access-and-security.md#users-and-authorization)), such as `forward`, `vault`, `files`, `vscode`, `gui`, `collab`, `access`, a machine's terminal core or chat host lifecycle, or a path of no category, receive `403 device_class_denied`; non-local HTTP port-forward creation continues to return `forward_local_only`, while remote desktop clients use `forward.stream` subject to `operate` grants on the target machine.
- **Transport drop**: the hublink session ends cleanly, aborting in-flight requests, channels and forward streams; clients reconnect by running a fresh `veldr dial` handshake (or WSS connection). The phone keeps the mutating operations whose outcome it cannot know as uncertain until its user resends or dismisses each.
- **WSS endpoint misconfigured**: an address without a host, a certificate without its key or a taken port stop `veldr serve` at startup (exit `1`); a client pinning another key fails in TLS (`tls_pin_mismatch`) before any hublink byte.

## Security

See [SECURITY.md](../../SECURITY.md) for the complete remote-mode rows covering `client.sock` (`0600` in `0700` runtime dir), `hub-identity.json` (`0600`), Noise IK and backend pubkey pinning, `socket-owner` scope, `DIAL_RELAY_MAGIC` privilege separation, restricted SSH pairing-only mode, remote session principals and device classes, remote vault session-derived `verifyKey`, and audit logging.

## Testing

- Hublink wire protocol and Noise IK vectors: `backend/shared/proto/hublink/*.test.ts`, `desktop/src/hublink.test.ts`, `spec/vectors/hublink/`.
- Hub identity, `paired_devices` store, 32-device cap, revocation hooks, `Access.setOnPairApproved`, owner recovery, and `/api/devices` routes: `backend/kernel/devices/devices.test.ts`.
- `client.sock` permissions/path, `socket-owner` scope restriction, `DIAL_RELAY_MAGIC` isolation, max 8 sessions, per-session limits, user/grant enforcement, instant revoke & user-disable teardown, P6 unknown-device `mode: 'pairing'` + approval flow, remote `forward.stream` `operate` & `device_class` checks, and audit events: `backend/kernel/hublink/hublink.test.ts`.
- CLI `dial`, `pair`, `devices` (including `hub_not_running` exit 3 and Windows exit 4): `backend/hosts/bun/remote-cli.test.ts`.
- WSS endpoint (address, self-signed certificate kept `0600` and renewed with the same pin, a mobile device's session through it, pairing-only strangers, wrong pins, operator certificates): `backend/kernel/hublink/wss.test.ts`; `serve --wss-listen` itself (its only TCP listener, pairing on `client.sock`, a mobile session over WSS, the pin across restarts; extended): `backend/hosts/bun/serve.test.ts`.
- The PWA's client stack against a real in-process hub (inbox, chat and terminal operations answered by the hub, other routes `device_class_denied`, pairing mode): `mobile/src/__tests__/hubSession.test.ts`; its queues and reconnect safety: `mobile/src/__tests__/mobileOpsSafety.test.ts`; against the built hub with a real terminal core over WSS: `e2e/tests/mobile.spec.ts` (`make e2e`).
- Remote Variable Vault session-derived `verifyKey`, cross-session nonce isolation, wrong-purpose rejection and `sessionDerived` vectors: `backend/features/vault/hub.test.ts`, `backend/features/vault/store.test.ts`, `spec/vectors/vault-unlock/relay.json`.
- Ownership boundary & backend API contract snapshot / breaking-change check: `backend/scripts/ownership.test.ts`, `backend/scripts/hub-api.test.ts`.
