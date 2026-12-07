# WebRTC L0 Transport Helper (`native/rtc`)

The WebRTC **L0** transport helper (Go, Pion) of the headless hub and the desktop app, part of the `native` Go module.

Noise IK encryption and authentication stay strictly end-to-end in TypeScript (`backend/shared/proto/hublink`); this process handles ICE, DTLS, SCTP, and WebRTC DataChannels only.

## DataChannels

| Lane ID | Label | Ordered | Reliable | Purpose |
| --- | --- | --- | --- | --- |
| `0` | `control` | `true` | reliable | Hublink control, RPC requests, terminal input |
| `1` | `events` | `true` | reliable | Hublink events, terminal output |
| `2` | `bulk` | `true` | reliable | Uploads, downloads, port forwards |
| `3` | `media` | `false` | `maxRetransmits: 0` | GUI window video frames (optional) |

## Private Binary Stdio Framing

Every frame on `stdin` (host → helper) and `stdout` (helper → host) uses a 10-byte prefix (`u32be length` + 6-byte header, max body 1 MiB):

```text
[0..3]  length : uint32be  (6 + len(body))
[4]     type   : uint8     (0x01=CMD, 0x02=EVENT, 0x03=DATA, 0x04=PAUSE, 0x05=DRAIN)
[5]     lane   : uint8     (0=control, 1=events, 2=bulk, 3=media; 0 for CMD/EVENT)
[6..9]  sid    : uint32be  (session ID; 0 for process-level ready/shutdown)
[10..]  body   : bytes     (UTF-8 JSON for CMD/EVENT, raw L0 payload for DATA, uint64be bufferedAmount for PAUSE/DRAIN)
```

- **Commands (`0x01`)**: `init`, `createOffer`, `createAnswer`, `setRemoteDescription`, `addIceCandidate`, `iceRestart`, `close`, `shutdown`.
- **Events (`0x02`)**: `ready`, `ack`, `sdp`, `iceCandidate`, `state`, `open` (reports negotiated SCTP `maxMessage`), `laneOpen`, `iceRestart` (`started` | `completed` | `failed`), `closed`, `error`.
- **Backpressure (`0x04`/`0x05`)**: Driven by DataChannel `BufferedAmount` / `SetBufferedAmountLowThreshold` (`OnBufferedAmountLow`).
- **ICE restart**: Executed in-process via `CreateOffer({ ICERestart: true })` without closing DataChannels or resetting L0 sessions.
- **A failed connection**: a PeerConnection that stays `failed` (ICE lost the other side: a phone that locked or left the network) for its grace (`Config.FailedGrace`, 15 s by default) ends its session (`closed` with `peer_connection_failed`), unless an ICE restart connects it again meanwhile, so a vanished peer does not hold one of the hub's WebRTC sessions.
- **Shutdown**: Exits cleanly and closes all PeerConnections on `stdin` EOF, `SIGTERM`/`SIGINT`, or `shutdown` command. Diagnostics go strictly to `stderr`.

Built and tested by [`native/build.sh`](../README.md).
