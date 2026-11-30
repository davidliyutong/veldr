# WebRTC L0 Transport Helper (`transports/webrtc`)

Standalone Go module implementing the shared WebRTC **L0** transport helper used by both the headless Hub and the Electron desktop app (`PLAN.md` §8.1).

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
- **Shutdown**: Exits cleanly and closes all PeerConnections on `stdin` EOF, `SIGTERM`/`SIGINT`, or `shutdown` command. Diagnostics go strictly to `stderr`.

## Building and Testing

```bash
# Run Go unit and Pion loopback peer-to-peer tests
cd transports/webrtc && go test -race ./...

# Build host binary into dist/webrtc/<slug>-rtc
./transports/webrtc/build.sh host

# Cross-compile all release targets + archives + SHA256SUMS
./transports/webrtc/build.sh release
```

## Wave 2 Packaging & Manifest Integration Notes

To integrate the helper binary into Stage 1/Stage 2 builds once Wave 2 merges `hublink-transports` into `hublink`:

1. **`backend/scripts/deps.ts`**: Add the `RTC_TRANSPORT: SubmoduleRelease` entry printed by `transports/webrtc/build.sh release` (pinned by `version` and per-platform `sha256` for `darwin-arm64`, `darwin-amd64`, `linux-amd64`, `linux-arm64`, `windows-amd64`) and register `'rtc-transport': RTC_TRANSPORT` in `ALL_SUBMODULES`.
2. **`Makefile`**: Add a helper build target invoking `transports/webrtc/build.sh host` (for local source builds) and include the fetched/built binary in `scripts/desktop.sh` alongside the Hub executable when remote connectivity is bundled.
