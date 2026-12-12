# WebRTC transport helper

The WebRTC transport (hublink's L0) of the headless hub and the desktop app, in Go on Pion, which the hub starts when a client offers a connection through the Cloud ([46](../../docs/features/46-remote-mode.md)). The hub drives it over a private framing on stdio (`internal/proto`).

## Decisions

- **Transport only.** The helper handles ICE, DTLS, SCTP and the DataChannels; hublink's Noise IK encryption and authentication stay in the hub's TypeScript, end to end, so the helper never holds a session's plaintext or keys.
- **One DataChannel per hublink lane** (`control`, `events`, `bulk`), each ordered and reliable, so a transfer on `bulk` does not hold up input and output.
- **Per-`(session, lane)` byte credit across stdio.** Outbound credit tracks Pion's `BufferedAmount` / `OnBufferedAmountLow` via `CREDIT` frames (`0x06`) and inbound credit gates reliable lanes per session, with 256 KiB stdio buffers. Rejected: relying only on asynchronous pause frames and a global stdin drain flag, under which one session's bulk traffic could stall other sessions on the shared pipe or queue unboundedly in Pion's SCTP send buffer.
- **ICE restart in place.** A restart renegotiates within the same PeerConnection without closing the DataChannels, so a connection that drops for a moment recovers without a new hublink session.
- **A failed peer ends its session.** A PeerConnection that stays failed (the phone locked or left the network) past a grace period ends its session, unless an ICE restart reconnects it meanwhile, so a vanished peer does not keep one of the hub's WebRTC sessions.
- **It ends with the hub**: on stdin's end or a signal it closes every PeerConnection and exits.

Built and tested by [`native/build.sh`](../README.md).
