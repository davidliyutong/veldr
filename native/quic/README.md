# QUIC transport helper

A pure-Go helper on quic-go that carries a hub ↔ node session over UDP once the machine's SSH session is upgraded ([02](../../docs/features/02-multi-machine-transport.md)): streams that do not block each other, unlike yamux over one TCP connection. The hub's and the node's `QuicMux` (`backend/shared/proto/quicmux.ts`) drive it over a private framing on stdio (`internal/frame`). The hub negotiates the upgrade over the SSH session, and any failure leaves the machine on yamux.

## Security decisions

- **Mutual pinning, no certificate authority.** Each side makes an ephemeral Ed25519 certificate in memory and pins the other's SPKI SHA-256, exchanged over the SSH session, which is already authenticated; TLS 1.3, exactly one certificate each, compared in constant time.
- **A one-time token** on the internal stream 0, sent right after the handshake and before any other stream; a wrong or late token closes the connection.
- **No lasting listener.** The node binds an ephemeral UDP port, accepts at most one authenticated connection before a deadline, and closes the listener at once.

## Flow-control decisions

- **Bidirectional per-stream byte credit across stdio.** Because every QUIC stream and datagram shares one stdio pipe between TypeScript and Go, both directions carry `STREAM_CREDIT` grants (`0x07`), each frame charges at least 1 KiB so small chunks cannot exhaust slots while credit remains, and Go enqueues outbound writes onto a non-blocking, byte-bounded per-stream queue (resetting only an offending stream on credit violation). Rejected: fixed-slot per-stream channels and pausing the shared `stdout` pipe, under which a slow consumer blocked sibling streams, datagrams, and `STREAM_RESET` cancellations.
- **256 KiB stdio buffers and pooled frame buffers.** Sized above a full data frame plus header so large transfers do not split every frame across two writes or churn the heap.

Built and tested by [`native/build.sh`](../README.md).
