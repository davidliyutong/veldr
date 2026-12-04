# QUIC Transport Helper (`transports/quic`)

Standalone pure-Go (`CGO_ENABLED=0`) QUIC transport helper built on `github.com/quic-go/quic-go` for Hub ↔ Node connections over UDP (RFC 9000, RFC 9001, RFC 9221).

## Security & Transport Model

- **Mutual SPKI SHA-256 pinning (TLS 1.3, ALPN `agent-quic/1`)**: On startup the helper generates an ephemeral Ed25519 self-signed X.509 certificate in memory and emits its lowercase 64-hex SPKI SHA-256 digest in the initial `ready` event. Both dialer and listener enforce `len(rawCerts) == 1` and constant-time SPKI comparison against the digest exchanged over the authenticated SSH+Yamux control channel; listeners require a client certificate (`tls.RequireAnyClientCert`).
- **One-time auth token handshake**: Immediately after TLS 1.3 completes, the dialer opens internal control stream `0` (never exposed as a user stream), writes `[u16be len][token bytes]`, half-closes write, and waits for a single-byte `0x01` ACK. The listener verifies the token in constant time within 2 seconds; failures immediately close the connection with QUIC application error `0x1001`.
- **Zero permanent listening ports**: `listen` binds an ephemeral UDP port (`:0` by default), enforces a strict accept deadline (default 10 s), accepts at most one authenticated connection, and immediately closes the QUIC listener while keeping that accepted connection active.
- **Independent bidirectional streams & datagrams**: Each logical user stream has its own QUIC flow-control window and independent writer goroutine (zero TCP head-of-line blocking), true bidirectional half-close (`STREAM_FIN`), stream-level reset (`STREAM_RESET`), Connection ID roaming, and RFC 9221 unreliable datagrams (`DATAGRAM`) for low-latency GUI video frames.

## Private Binary Stdio Framing

Every frame on `stdin` (host → helper) and `stdout` (helper → host) uses a 9-byte prefix (`u32be length` + `u8 type` + `u32be streamId`, max body `1 MiB`):

```text
[0..3]  length   : uint32be  (5 + len(body))
[4]     type     : uint8     (0x01=CMD, 0x02=EVENT, 0x03=STREAM_DATA, 0x04=STREAM_FIN, 0x05=STREAM_RESET, 0x06=DATAGRAM)
[5..8]  streamId : uint32be  (0 for CMD/EVENT/DATAGRAM; logical u32 ID >= 1 for stream frames)
[9..]   body     : bytes     (UTF-8 JSON for CMD/EVENT, raw bytes for STREAM_DATA/DATAGRAM, optional UTF-8 code for STREAM_RESET)
```

| Frame Type | Byte | `streamId` | Direction | Payload |
| --- | --- | --- | --- | --- |
| `CMD` | `0x01` | `0` | host → helper | JSON: `init`, `listen`, `dial`, `openStream`, `close`, `shutdown` |
| `EVENT` | `0x02` | `0` | helper → host | JSON: `ready`, `identity`, `listening`, `connected`, `streamOpened`, `closed`, `error` |
| `STREAM_DATA` | `0x03` | `>= 1` | bidirectional | Raw stream bytes (helper emits chunks `<= 64 KiB`) |
| `STREAM_FIN` | `0x04` | `>= 1` | bidirectional | Empty body; half-closes the stream write side / signals peer EOF |
| `STREAM_RESET` | `0x05` | `>= 1` | bidirectional | Optional short UTF-8 error code; aborts both stream directions |
| `DATAGRAM` | `0x06` | `0` | bidirectional | Raw RFC 9221 unreliable QUIC datagram |

All diagnostic logs go strictly to `stderr`. The helper shuts down cleanly and closes all sockets on `shutdown`, `stdin` EOF, `SIGTERM`, or `SIGINT`.

## Building and Testing

```bash
# Run unit and loopback QUIC integration tests with the Go race detector
cd transports/quic && go test -race -v ./...

# Static analysis with CGO disabled
cd transports/quic && CGO_ENABLED=0 go vet ./...

# Build host binary into dist/quic/<slug>-quic
./transports/quic/build.sh host

# Cross-compile all release targets + archives + SHA256SUMS
./transports/quic/build.sh release
```
