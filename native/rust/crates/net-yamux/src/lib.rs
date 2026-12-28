//! Pure-Rust HashiCorp yamux v0.1.x stream multiplexer with full LEDBAT/AIMD
//! 50ms queueing-delay congestion control, wire-compatible with
//! `backend/shared/proto/yamux.ts` and `hashicorp/yamux`.

pub mod error;
pub mod frame;
pub mod ledbat;
pub mod session;

pub use error::YamuxError;
pub use frame::{flags, goaway, FrameHeader, FrameType, HEADER_LEN, INITIAL_WINDOW, VERSION};
pub use ledbat::{
    LedbatController, BASE_BUCKETS, BASE_BUCKET_MS, BUDGET_STEP, INITIAL_BUDGET, MAX_BUDGET,
    MAX_FRAME, MAX_PROBES, MIN_BUDGET, MIN_FRAME, TARGET_QUEUE_MS,
};
pub use session::{
    Clock, Config, Role, YamuxRecvStream, YamuxSendStream, YamuxSession, YamuxStream,
    YamuxStreamControl, CLOSE_DRAIN_TIMEOUT, DEFAULT_ACCEPT_BACKLOG, DEFAULT_KEEP_ALIVE,
    DEFAULT_MAX_STREAM_WINDOW, DEFAULT_STREAM_CLOSE_TIMEOUT, DEFAULT_STREAM_OPEN_TIMEOUT,
    DEFAULT_WRITE_TIMEOUT,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::io;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::task::{Context, Poll, Waker};
    use std::time::Duration;

    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};

    fn pattern(len: usize, seed: u32) -> Vec<u8> {
        let mut s = seed.wrapping_mul(2_654_435_761) | 1;
        let mut out = vec![0u8; len];
        for b in &mut out {
            s ^= s << 13;
            s ^= s >> 17;
            s ^= s << 5;
            *b = (s & 0xff) as u8;
        }
        out
    }

    fn duplex_pair(server_cfg: Config, client_cfg: Config) -> (YamuxSession, YamuxSession) {
        let (a, b) = tokio::io::duplex(256 * 1024);
        let client = YamuxSession::client(a, client_cfg).unwrap();
        let server = YamuxSession::server(b, server_cfg).unwrap();
        (client, server)
    }

    #[tokio::test]
    async fn cancelled_accept_does_not_consume_a_delivered_syn() {
        let (client, server) = duplex_pair(Config::default(), Config::default());
        let mut accept = Box::pin(server.accept_stream());
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(accept.as_mut(), cx).is_pending());
            Poll::Ready(())
        })
        .await;
        let mut outgoing = client.open_stream().await.unwrap();
        outgoing.write_all(b"one").await.unwrap();
        client.ping().await.unwrap();
        drop(accept);
        let mut incoming = tokio::time::timeout(Duration::from_secs(1), server.accept_stream())
            .await
            .unwrap()
            .unwrap();
        let mut bytes = [0; 3];
        incoming.read_exact(&mut bytes).await.unwrap();
        assert_eq!(&bytes, b"one");
    }

    #[test]
    fn wire_header_roundtrip_and_validation() {
        let hdr = FrameHeader::new(
            FrameType::WindowUpdate,
            flags::SYN | flags::ACK,
            42,
            786_432,
        );
        let raw = hdr.encode();
        assert_eq!(raw[0], 0); // VERSION
        assert_eq!(raw[1], 1); // T_WINDOW
        assert_eq!(u16::from_be_bytes([raw[2], raw[3]]), 3); // SYN | ACK
        assert_eq!(u32::from_be_bytes([raw[4], raw[5], raw[6], raw[7]]), 42);
        assert_eq!(
            u32::from_be_bytes([raw[8], raw[9], raw[10], raw[11]]),
            786_432
        );
        assert_eq!(FrameHeader::decode(&raw).unwrap(), hdr);

        // Bad version rejected.
        let mut bad_ver = raw;
        bad_ver[0] = 1;
        assert_eq!(FrameHeader::decode(&bad_ver).unwrap_err().code(), "EPROTO");

        // Bad frame type rejected.
        let mut bad_type = raw;
        bad_type[1] = 4;
        assert_eq!(FrameHeader::decode(&bad_type).unwrap_err().code(), "EPROTO");
    }

    #[tokio::test]
    async fn receive_limit_checked_as_soon_as_header_completes() {
        let (mut raw_peer, sess_end) = tokio::io::duplex(4096);
        let cfg = Config {
            max_stream_window: INITIAL_WINDOW,
            keep_alive: Duration::ZERO,
            ..Config::default()
        };
        let sess = YamuxSession::server(sess_end, cfg).unwrap();

        let bad_hdr = FrameHeader::new(FrameType::Data, 0, 1, INITIAL_WINDOW + 1).encode();
        // Send first 5 bytes: session must remain open until full 12-byte header arrives.
        raw_peer.write_all(&bad_hdr[..5]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(15)).await;
        assert!(!sess.is_closed());

        // Send remaining 7 header bytes without body: immediately closes with EPROTO!
        raw_peer.write_all(&bad_hdr[5..]).await.unwrap();
        let close_err = tokio::time::timeout(Duration::from_secs(2), sess.closed())
            .await
            .expect("session should close on oversized header")
            .expect("expected protocol error");
        assert_eq!(close_err.code(), "EPROTO");
        assert!(sess.is_closed());
    }

    #[tokio::test]
    async fn concurrent_streams_half_close_and_ping() {
        let (client, server) = duplex_pair(Config::default(), Config::default());

        // Echo + half-close server.
        let srv = server.clone();
        let server_task = tokio::spawn(async move {
            for _ in 0..16 {
                let mut s = srv.accept_stream().await.unwrap();
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    s.read_to_end(&mut req).await.unwrap();
                    let mut reply = b"ok:".to_vec();
                    reply.extend_from_slice(&req);
                    s.write_all(&reply).await.unwrap();
                    s.shutdown().await.unwrap();
                });
            }
        });

        let mut set = tokio::task::JoinSet::new();
        for i in 0..16u32 {
            let cli = client.clone();
            set.spawn(async move {
                let mut s = cli.open_stream().await.unwrap();
                assert_eq!(s.id() % 2, 1); // client opens odd IDs
                let data = pattern(32 * 1024 + (i as usize) * 1024, i);
                s.write_all(&data).await.unwrap();
                s.shutdown().await.unwrap(); // half-close write: reply still arrives!

                let mut got = Vec::new();
                s.read_to_end(&mut got).await.unwrap();
                assert_eq!(&got[..3], b"ok:");
                assert_eq!(&got[3..], data.as_slice());
            });
        }
        while let Some(res) = set.join_next().await {
            res.unwrap();
        }
        server_task.await.unwrap();

        let rtt = client.ping().await.unwrap();
        assert!(rtt < Duration::from_secs(2));
        client.close();
        server.close();
    }

    #[tokio::test]
    async fn grow_window_allows_large_write_before_peer_reads() {
        let (client, server) = duplex_pair(Config::default(), Config::default());
        let mut cs = client.open_stream().await.unwrap();
        let mut ss = server.accept_stream().await.unwrap();
        ss.grow_window(8 << 20);
        // Ensure window update reached client before the write.
        client.ping().await.unwrap();

        let sent = pattern(3 << 20, 1);
        let want_hash = Sha256::digest(&sent);

        let send_clone = sent.clone();
        let writer = tokio::spawn(async move {
            cs.write_all(&send_clone).await.unwrap();
            cs.shutdown().await.unwrap();
        });

        // Writer can complete all 3 MiB even while peer reads concurrently (grown window > 1 MiB).
        let mut got = Vec::with_capacity(sent.len());
        ss.read_to_end(&mut got).await.unwrap();
        writer.await.unwrap();

        assert_eq!(got.len(), sent.len());
        assert_eq!(Sha256::digest(&got).as_slice(), want_hash.as_slice());
        assert!(!client.is_closed());
        assert!(!server.is_closed());

        client.close();
        server.close();
    }

    #[tokio::test]
    async fn reset_stream_and_accept_backlog_refusal() {
        // 1. Reset propagates ECONNRESET to peer without killing session.
        {
            let (client, server) = duplex_pair(Config::default(), Config::default());
            let mut cs = client.open_stream().await.unwrap();
            cs.write_all(b"x").await.unwrap();
            let mut ss = server.accept_stream().await.unwrap();
            let mut one = [0u8; 1];
            ss.read_exact(&mut one).await.unwrap();

            cs.reset();
            let err = ss.read(&mut one).await.unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::ConnectionReset);
            assert!(!client.is_closed());
            assert!(!server.is_closed());
            client.close();
            server.close();
        }

        // 2. Streams beyond acceptBacklog are immediately refused with RST.
        {
            let srv_cfg = Config {
                accept_backlog: 2,
                ..Config::default()
            };
            let (client, server) = duplex_pair(srv_cfg, Config::default());
            let _s1 = client.open_stream().await.unwrap();
            let _s2 = client.open_stream().await.unwrap();
            let mut s3 = client.open_stream().await.unwrap();

            let mut buf = [0u8; 1];
            let err = tokio::time::timeout(Duration::from_secs(2), s3.read(&mut buf))
                .await
                .expect("3rd stream should receive RST")
                .unwrap_err();
            assert_eq!(err.kind(), io::ErrorKind::ConnectionReset);
            client.close();
            server.close();
        }
    }

    #[tokio::test]
    async fn goaway_blocks_new_opens_and_closing_session_preserves_buffered_reads() {
        // GOAWAY_NORMAL blocks new open_stream() while existing stream keeps working.
        {
            let (client, server) = duplex_pair(Config::default(), Config::default());
            let mut existing = client.open_stream().await.unwrap();
            let mut accepted = server.accept_stream().await.unwrap();

            server.go_away();
            client.ping().await.unwrap(); // ensure GOAWAY processed

            let err = client.open_stream().await.err().expect("open must fail");
            assert_eq!(err, YamuxError::RemoteGoAway);

            existing.write_all(b"still-open").await.unwrap();
            existing.shutdown().await.unwrap();
            let mut got = Vec::new();
            accepted.read_to_end(&mut got).await.unwrap();
            assert_eq!(got, b"still-open");

            client.close();
            server.close();
        }

        // Closing session delivers already-buffered data before EOF and fails new opens.
        {
            let (client, server) = duplex_pair(Config::default(), Config::default());
            let mut cs = client.open_stream().await.unwrap();
            cs.write_all(b"hi").await.unwrap();
            cs.flush().await.unwrap();
            let mut ss = server.accept_stream().await.unwrap();
            client.ping().await.unwrap(); // ensure "hi" arrived on server before close
            client.close();

            let mut got = Vec::new();
            ss.read_to_end(&mut got).await.unwrap();
            assert_eq!(got, b"hi");
            assert_eq!(
                client.open_stream().await.err(),
                Some(YamuxError::SessionShutdown)
            );
            server.close();
        }
    }

    #[tokio::test(start_paused = true)]
    async fn traffic_aware_keepalive_suppresses_pings_during_traffic_and_times_out_on_silence() {
        let (raw_peer, sess_end) = tokio::io::duplex(64 * 1024);
        let epoch = tokio::time::Instant::now();
        let clock: Clock = Arc::new(move || epoch.elapsed().as_secs_f64() * 1000.0);

        let cfg = Config {
            keep_alive: Duration::from_secs(15),
            write_timeout: Duration::from_secs(30),
            stream_open_timeout: Duration::ZERO,
            clock: Some(clock),
            ..Config::default()
        };
        let sess = YamuxSession::client(sess_end, cfg).unwrap();

        // Capture all outgoing frames written by sess.
        let sent_pings = Arc::new(AtomicUsize::new(0));
        let sp = sent_pings.clone();
        let (mut peer_r, mut peer_w) = tokio::io::split(raw_peer);
        let reader_task = tokio::spawn(async move {
            let mut h = [0u8; HEADER_LEN];
            while peer_r.read_exact(&mut h).await.is_ok() {
                if let Ok(hdr) = FrameHeader::decode(&h) {
                    if hdr.frame_type == FrameType::Ping {
                        sp.fetch_add(1, Ordering::SeqCst);
                    } else if hdr.frame_type == FrameType::Data && hdr.length > 0 {
                        let mut skip = vec![0u8; hdr.length as usize];
                        if peer_r.read_exact(&mut skip).await.is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let st = sess.open_stream().await.unwrap();
        let ack = FrameHeader::new(FrameType::WindowUpdate, flags::ACK, st.id(), 0).encode();
        peer_w.write_all(&ack).await.unwrap();
        tokio::task::yield_now().await;

        // Phase 1: continuous inbound T_DATA/T_WINDOW every 10s for 60s -> zero PINGs sent!
        sent_pings.store(0, Ordering::SeqCst);
        for i in 0..6u8 {
            tokio::time::advance(Duration::from_secs(10)).await;
            tokio::task::yield_now().await;
            if i % 2 == 0 {
                let h = FrameHeader::new(FrameType::Data, 0, st.id(), 16).encode();
                peer_w.write_all(&h).await.unwrap();
                peer_w.write_all(&[i; 16]).await.unwrap();
            } else {
                let h = FrameHeader::new(FrameType::WindowUpdate, 0, st.id(), 1024).encode();
                peer_w.write_all(&h).await.unwrap();
            }
            tokio::task::yield_now().await;
            assert!(!sess.is_closed());
        }
        assert_eq!(sent_pings.load(Ordering::SeqCst), 0);

        // Phase 2: idle for 15s -> keepalive PING IS sent; then inbound T_DATA keeps
        // arriving every 10s for 50s (> 30s writeTimeout) without answering PING -> stays alive!
        tokio::time::advance(Duration::from_secs(15)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(sent_pings.load(Ordering::SeqCst) >= 1);

        for _ in 0..5 {
            tokio::time::advance(Duration::from_secs(10)).await;
            let h = FrameHeader::new(FrameType::Data, 0, st.id(), 16).encode();
            peer_w.write_all(&h).await.unwrap();
            peer_w.write_all(&[0xaa; 16]).await.unwrap();
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            assert!(!sess.is_closed());
        }

        // Phase 3: genuine silence -> keepalive times out!
        tokio::time::advance(Duration::from_secs(15)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(!sess.is_closed());
        tokio::time::advance(Duration::from_secs(30)).await;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(sess.is_closed());
        assert_eq!(sess.closed().await, Some(YamuxError::KeepAliveTimeout));

        reader_task.abort();
    }

    // -----------------------------------------------------------------------
    // Simulated delayed SSH pipe (matches `yamux.test.ts`'s `Lane` + `Link`)
    // -----------------------------------------------------------------------

    struct LaneState {
        rate_per_ms: usize,
        delay_ms: u64,
        absorb_bytes: usize,
        queue: VecDeque<Vec<u8>>,
        queued: usize,
        flying: VecDeque<(u64, Vec<u8>)>,
        delivered: VecDeque<u8>,
        write_waker: Option<Waker>,
        read_waker: Option<Waker>,
        closed: bool,
    }

    impl LaneState {
        fn new(rate_per_ms: usize, delay_ms: u64, absorb_bytes: usize) -> Self {
            Self {
                rate_per_ms,
                delay_ms,
                absorb_bytes,
                queue: VecDeque::new(),
                queued: 0,
                flying: VecDeque::new(),
                delivered: VecDeque::new(),
                write_waker: None,
                read_waker: None,
                closed: false,
            }
        }

        fn step(&mut self, now_ms: u64) {
            let mut budget = self.rate_per_ms;
            while budget > 0 {
                let Some(head) = self.queue.front_mut() else {
                    break;
                };
                let n = budget.min(head.len());
                let chunk: Vec<u8> = if n == head.len() {
                    self.queue.pop_front().unwrap()
                } else {
                    head.drain(..n).collect()
                };
                self.flying.push_back((now_ms + self.delay_ms, chunk));
                self.queued -= n;
                budget -= n;
            }
            let mut delivered_any = false;
            while let Some((at, _)) = self.flying.front() {
                if *at <= now_ms {
                    let (_, chunk) = self.flying.pop_front().unwrap();
                    self.delivered.extend(chunk);
                    delivered_any = true;
                } else {
                    break;
                }
            }
            if delivered_any {
                if let Some(w) = self.read_waker.take() {
                    w.wake();
                }
            }
            if self.queued < self.absorb_bytes {
                if let Some(w) = self.write_waker.take() {
                    w.wake();
                }
            }
        }
    }

    struct SimEndpoint {
        tx: Arc<Mutex<LaneState>>,
        rx: Arc<Mutex<LaneState>>,
    }

    impl AsyncRead for SimEndpoint {
        fn poll_read(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            let mut rx = self.rx.lock().unwrap();
            if !rx.delivered.is_empty() {
                let n = buf.remaining().min(rx.delivered.len());
                let chunk: Vec<u8> = rx.delivered.drain(..n).collect();
                buf.put_slice(&chunk);
                return Poll::Ready(Ok(()));
            }
            if rx.closed {
                return Poll::Ready(Ok(()));
            }
            rx.read_waker = Some(cx.waker().clone());
            Poll::Pending
        }
    }

    impl AsyncWrite for SimEndpoint {
        fn poll_write(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            let mut tx = self.tx.lock().unwrap();
            if tx.closed {
                return Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed")));
            }
            if tx.queued >= tx.absorb_bytes {
                tx.write_waker = Some(cx.waker().clone());
                return Poll::Pending;
            }
            tx.queue.push_back(buf.to_vec());
            tx.queued += buf.len();
            Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            let mut tx = self.tx.lock().unwrap();
            tx.closed = true;
            if let Some(w) = tx.read_waker.take() {
                w.wake();
            }
            Poll::Ready(Ok(()))
        }
    }

    struct SimLink {
        now_ms: Arc<AtomicU64>,
        ab: Arc<Mutex<LaneState>>,
        ba: Arc<Mutex<LaneState>>,
    }

    impl SimLink {
        fn new(
            rate_per_ms: usize,
            delay_ms: u64,
            absorb_bytes: usize,
        ) -> (Self, SimEndpoint, SimEndpoint) {
            let ab = Arc::new(Mutex::new(LaneState::new(
                rate_per_ms,
                delay_ms,
                absorb_bytes,
            )));
            let ba = Arc::new(Mutex::new(LaneState::new(
                rate_per_ms,
                delay_ms,
                absorb_bytes,
            )));
            let a = SimEndpoint {
                tx: ab.clone(),
                rx: ba.clone(),
            };
            let b = SimEndpoint {
                tx: ba.clone(),
                rx: ab.clone(),
            };
            (
                Self {
                    now_ms: Arc::new(AtomicU64::new(0)),
                    ab,
                    ba,
                },
                a,
                b,
            )
        }

        fn clock(&self) -> Clock {
            let now = self.now_ms.clone();
            Arc::new(move || now.load(Ordering::Relaxed) as f64)
        }

        fn now(&self) -> u64 {
            self.now_ms.load(Ordering::Relaxed)
        }

        fn set_delay(&self, delay_ms: u64) {
            self.ab.lock().unwrap().delay_ms = delay_ms;
            self.ba.lock().unwrap().delay_ms = delay_ms;
        }

        async fn run_until(&self, ms: u64, mut done: impl FnMut() -> bool) {
            for _ in 0..ms {
                if done() {
                    break;
                }
                let t = self.now_ms.fetch_add(1, Ordering::Relaxed) + 1;
                self.ab.lock().unwrap().step(t);
                self.ba.lock().unwrap().step(t);
                for _ in 0..3 {
                    tokio::task::yield_now().await;
                }
            }
        }
    }

    #[tokio::test]
    async fn ledbat_throttles_bulk_and_single_frame_bypass_keeps_interactive_rtt_low() {
        // 1 MB/s (1000 B/ms), 20ms one-way propagation delay (40ms base RTT),
        // 2 MiB SSH pipe absorption window (matches yamux.test.ts!).
        let (link, end_a, end_b) = SimLink::new(1000, 20, 2 << 20);
        let cfg = Config {
            keep_alive: Duration::ZERO,
            stream_open_timeout: Duration::ZERO,
            write_timeout: Duration::ZERO,
            clock: Some(link.clock()),
            ..Config::default()
        };
        let client = YamuxSession::client(end_a, cfg.clone()).unwrap();
        let server = YamuxSession::server(end_b, cfg).unwrap();

        let (mut echo_r, mut echo_w) = client.open_stream().await.unwrap().into_split();
        echo_w.write_all(b"hi").await.unwrap();
        let mut bulk = client.open_stream().await.unwrap();
        bulk.write_all(b"x").await.unwrap();

        // Accept both streams on server while stepping virtual link.
        let srv_setup = tokio::spawn(async move {
            let mut echoing = server.accept_stream().await.unwrap();
            tokio::spawn(async move {
                let mut buf = [0u8; 256];
                while let Ok(n) = echoing.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if echoing.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
            let mut sink = server.accept_stream().await.unwrap();
            sink.grow_window(4 << 20);
            let received = Arc::new(AtomicUsize::new(0));
            let r = received.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 64 * 1024];
                while let Ok(n) = sink.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    r.fetch_add(n, Ordering::Relaxed);
                }
            });
            (server, received)
        });

        let echoed_hi = Arc::new(AtomicBool::new(false));
        let eh = echoed_hi.clone();
        let echo_reader = tokio::spawn(async move {
            let mut b = [0u8; 2];
            echo_r.read_exact(&mut b).await.unwrap();
            assert_eq!(&b, b"hi");
            eh.store(true, Ordering::SeqCst);

            // Wait for the interactive keystroke 'k' during bulk flood.
            let mut k = [0u8; 1];
            echo_r.read_exact(&mut k).await.unwrap();
            assert_eq!(&k, b"k");
        });

        link.run_until(300, || echoed_hi.load(Ordering::SeqCst))
            .await;
        assert!(echoed_hi.load(Ordering::SeqCst));
        let (server, received) = srv_setup.await.unwrap();

        // Pump continuous bulk transfer in background.
        let running = Arc::new(AtomicBool::new(true));
        let run_flag = running.clone();
        let bulk_task = tokio::spawn(async move {
            let chunk = vec![7u8; 64 * 1024];
            while run_flag.load(Ordering::Relaxed) {
                if bulk.write_all(&chunk).await.is_err() {
                    break;
                }
            }
        });

        // Reach LEDBAT steady state (3 virtual seconds).
        link.run_until(3000, || false).await;

        // Verify bulk stream still fills >= 80% of the 1 MB/s link.
        let before = received.load(Ordering::Relaxed);
        link.run_until(1000, || false).await;
        let throughput_1s = received.load(Ordering::Relaxed) - before;
        assert!(
            throughput_1s > 800_000,
            "bulk stream should fill link (>800 KB/s), got {throughput_1s}"
        );

        // Send interactive 1-byte keystroke 'k' while bulk flood saturates the pipe!
        let sent_at = link.now();
        echo_w.write_all(b"k").await.unwrap();
        link.run_until(5000, || echo_reader.is_finished()).await;
        let round_trip = link.now() - sent_at;
        assert!(
            echo_reader.is_finished(),
            "interactive keystroke did not echo"
        );
        // 40ms base RTT + ~50ms LEDBAT target queue (far below seconds of 2 MiB pipe bloat!).
        assert!(
            round_trip < 150,
            "interactive RTT should stay <150ms under LEDBAT, got {round_trip}ms"
        );

        running.store(false, Ordering::Relaxed);
        client.close();
        server.close();
        let _ = bulk_task.await;
        echo_reader.await.unwrap();
    }

    #[tokio::test]
    async fn ledbat_forgets_stale_base_rtt_after_long_idle_route_change() {
        let (link, end_a, end_b) = SimLink::new(1000, 10, 2 << 20);
        let cfg = Config {
            keep_alive: Duration::ZERO,
            stream_open_timeout: Duration::ZERO,
            write_timeout: Duration::ZERO,
            clock: Some(link.clock()),
            ..Config::default()
        };
        let client = YamuxSession::client(end_a, cfg.clone()).unwrap();
        let server = YamuxSession::server(end_b, cfg).unwrap();

        let mut bulk = client.open_stream().await.unwrap();
        bulk.write_all(b"x").await.unwrap();

        let received = Arc::new(AtomicUsize::new(0));
        let r = received.clone();
        let srv_accept = tokio::spawn(async move {
            let mut sink = server.accept_stream().await.unwrap();
            sink.grow_window(4 << 20);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 64 * 1024];
                while let Ok(n) = sink.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    r.fetch_add(n, Ordering::Relaxed);
                }
            });
            server
        });

        link.run_until(200, || received.load(Ordering::Relaxed) >= 1)
            .await;
        let server = srv_accept.await.unwrap();

        // Advance virtual clock 1 hour (past 10x1min base-RTT window) and raise route delay 10ms -> 60ms.
        link.now_ms.fetch_add(60 * 60_000, Ordering::Relaxed);
        link.set_delay(60);

        let running = Arc::new(AtomicBool::new(true));
        let run_flag = running.clone();
        let bulk_task = tokio::spawn(async move {
            let chunk = vec![7u8; 64 * 1024];
            while run_flag.load(Ordering::Relaxed) {
                if bulk.write_all(&chunk).await.is_err() {
                    break;
                }
            }
        });

        link.run_until(3000, || false).await;
        let before = received.load(Ordering::Relaxed);
        link.run_until(1000, || false).await;
        let throughput_1s = received.load(Ordering::Relaxed) - before;
        assert!(
            throughput_1s > 800_000,
            "after 1h idle + route change, link should still fill (>800 KB/s), got {throughput_1s}"
        );

        running.store(false, Ordering::Relaxed);
        client.close();
        server.close();
        let _ = bulk_task.await;
    }

    #[tokio::test(start_paused = true)]
    async fn write_progress_keeps_session_open_while_stalled_writer_times_out() {
        struct ControlledWriter {
            allow_writes: Arc<AtomicUsize>,
            waker: Arc<Mutex<Option<Waker>>>,
        }

        impl AsyncWrite for ControlledWriter {
            fn poll_write(
                self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buf: &[u8],
            ) -> Poll<io::Result<usize>> {
                if self.allow_writes.load(Ordering::SeqCst) > 0 {
                    self.allow_writes.fetch_sub(1, Ordering::SeqCst);
                    Poll::Ready(Ok(buf.len()))
                } else {
                    *self.waker.lock().unwrap() = Some(cx.waker().clone());
                    Poll::Pending
                }
            }

            fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
                Poll::Ready(Ok(()))
            }

            fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
                Poll::Ready(Ok(()))
            }
        }

        let allow = Arc::new(AtomicUsize::new(0));
        let waker = Arc::new(Mutex::new(None::<Waker>));
        let writer = ControlledWriter {
            allow_writes: allow.clone(),
            waker: waker.clone(),
        };

        let cfg = Config {
            keep_alive: Duration::ZERO,
            stream_open_timeout: Duration::ZERO,
            write_timeout: Duration::from_secs(30),
            ..Config::default()
        };
        struct PendingReader;
        impl AsyncRead for PendingReader {
            fn poll_read(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &mut ReadBuf<'_>,
            ) -> Poll<io::Result<()>> {
                Poll::Pending
            }
        }

        let sess = YamuxSession::from_split(PendingReader, writer, Role::Client, cfg).unwrap();

        // Queue several frames and allow one write every 20s (< 30s timeout) -> stays alive!
        for _ in 0..4 {
            let _ = sess.open_stream().await.unwrap();
        }
        for _ in 0..4 {
            tokio::time::advance(Duration::from_secs(20)).await;
            allow.fetch_add(1, Ordering::SeqCst);
            if let Some(w) = waker.lock().unwrap().take() {
                w.wake();
            }
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            assert!(!sess.is_closed());
        }

        // Now queue one more frame and never allow progress for 30s -> WriteTimeout!
        let _ = sess.open_stream().await.unwrap();
        tokio::time::advance(Duration::from_secs(31)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(sess.is_closed());
        assert_eq!(sess.closed().await, Some(YamuxError::WriteTimeout));
    }

    #[tokio::test(start_paused = true)]
    async fn stream_open_timeout_and_half_close_before_ack_and_close_timeout() {
        // 1. Un-ACKed open stream triggers StreamOpenTimeout.
        {
            let (_raw_peer, sess_end) = tokio::io::duplex(4096);
            let cfg = Config {
                keep_alive: Duration::ZERO,
                stream_open_timeout: Duration::from_millis(500),
                ..Config::default()
            };
            let sess = YamuxSession::client(sess_end, cfg).unwrap();
            let _st = sess.open_stream().await.unwrap();
            tokio::time::advance(Duration::from_millis(600)).await;
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            assert!(sess.is_closed());
            assert_eq!(sess.closed().await, Some(YamuxError::StreamOpenTimeout));
        }

        // 2. Half-closing an un-ACKed stream cancels its open timer and fires close_timeout cleanly.
        {
            let (client, server) = duplex_pair(
                Config {
                    keep_alive: Duration::ZERO,
                    stream_open_timeout: Duration::ZERO,
                    ..Config::default()
                },
                Config {
                    keep_alive: Duration::ZERO,
                    stream_open_timeout: Duration::from_millis(400),
                    stream_close_timeout: Duration::from_millis(800),
                    ..Config::default()
                },
            );
            let mut st = client.open_stream().await.unwrap();
            st.write_all(b"req").await.unwrap();
            st.shutdown().await.unwrap(); // peer never accepts/ACKs, but local half-close clears open timer

            tokio::time::advance(Duration::from_millis(500)).await;
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            assert!(!client.is_closed());
            assert_eq!(client.num_streams(), 1);

            // After stream_close_timeout (800ms total), half-closed stream is forgotten without killing session.
            tokio::time::advance(Duration::from_millis(400)).await;
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            assert!(!client.is_closed());
            assert_eq!(client.num_streams(), 0);

            client.close();
            server.close();
        }
    }

    #[tokio::test]
    async fn sender_stops_at_stream_window_until_reader_reads() {
        let (client, server) = duplex_pair(
            Config {
                keep_alive: Duration::ZERO,
                ..Config::default()
            },
            Config {
                keep_alive: Duration::ZERO,
                ..Config::default()
            },
        );
        let mut cs = client.open_stream().await.unwrap();
        let mut ss = server.accept_stream().await.unwrap();

        let written = Arc::new(AtomicUsize::new(0));
        let w = written.clone();
        const TOTAL: usize = 3 << 20; // 3 MiB > 1 MiB default max_stream_window
        let writer = tokio::spawn(async move {
            let chunk = vec![0x42u8; 64 * 1024];
            let mut rem = TOTAL;
            while rem > 0 {
                let n = rem.min(chunk.len());
                cs.write_all(&chunk[..n]).await.unwrap();
                rem -= n;
                w.fetch_add(n, Ordering::SeqCst);
            }
            cs.shutdown().await.unwrap();
        });

        // While server does not read, sender must stall around 1 MiB stream window.
        tokio::time::sleep(Duration::from_millis(120)).await;
        let stalled = written.load(Ordering::SeqCst);
        assert!(
            stalled >= INITIAL_WINDOW as usize && stalled < TOTAL,
            "expected sender stalled at window in [256KiB, 3MiB), got {stalled}"
        );
        assert!(!writer.is_finished());

        // Reading drains the stream and opens window updates until all 3 MiB arrive.
        let mut got = Vec::with_capacity(TOTAL);
        ss.read_to_end(&mut got).await.unwrap();
        writer.await.unwrap();
        assert_eq!(got.len(), TOTAL);
        assert_eq!(written.load(Ordering::SeqCst), TOTAL);

        client.close();
        server.close();
    }

    #[tokio::test]
    async fn local_close_preserves_data_with_fin_and_validates_syn_and_grow_window() {
        // 1. Config rejects accept_backlog == 0.
        let (_a, b) = tokio::io::duplex(4096);
        let err = YamuxSession::client(
            b,
            Config {
                accept_backlog: 0,
                ..Config::default()
            },
        )
        .err()
        .expect("accept_backlog 0 must fail");
        assert_eq!(err.code(), "EINVAL");

        // 2. Receiving T_DATA | FIN while in LocalClose preserves final body bytes.
        {
            let (mut raw_peer, sess_end) = tokio::io::duplex(64 * 1024);
            let client = YamuxSession::client(
                sess_end,
                Config {
                    keep_alive: Duration::ZERO,
                    ..Config::default()
                },
            )
            .unwrap();
            let mut st = client.open_stream().await.unwrap();
            let sid = st.id();
            // Client half-closes write -> LocalClose.
            st.shutdown().await.unwrap();
            // Drain client's SYN + FIN control frames from raw_peer.
            let mut drain = [0u8; 24];
            raw_peer.read_exact(&mut drain).await.unwrap();

            // Server sends single T_DATA | ACK | FIN frame containing final response bytes.
            let payload = b"final-body-with-fin";
            let hdr = FrameHeader::new(
                FrameType::Data,
                flags::ACK | flags::FIN,
                sid,
                payload.len() as u32,
            )
            .encode();
            raw_peer.write_all(&hdr).await.unwrap();
            raw_peer.write_all(payload).await.unwrap();

            let mut got = Vec::new();
            st.read_to_end(&mut got).await.unwrap();
            assert_eq!(got, payload);
            client.close();
        }

        // 3. Peer SYN with stream ID 0 or wrong parity (odd ID sent to client) fails with EPROTO.
        for bad_id in [0u32, 3u32] {
            let (mut raw_peer, sess_end) = tokio::io::duplex(4096);
            let client = YamuxSession::client(
                sess_end,
                Config {
                    keep_alive: Duration::ZERO,
                    ..Config::default()
                },
            )
            .unwrap();
            let bad_syn = FrameHeader::new(FrameType::WindowUpdate, flags::SYN, bad_id, 0).encode();
            raw_peer.write_all(&bad_syn).await.unwrap();
            let close_err = tokio::time::timeout(Duration::from_secs(2), client.closed())
                .await
                .expect("session should close on invalid SYN stream id")
                .expect("expected protocol error");
            assert_eq!(close_err.code(), "EPROTO");
        }

        // 4. grow_window allows single T_DATA frame larger than default max_stream_window.
        {
            let (mut raw_peer, sess_end) = tokio::io::duplex(2 << 20);
            let client = YamuxSession::client(
                sess_end,
                Config {
                    keep_alive: Duration::ZERO,
                    max_stream_window: INITIAL_WINDOW,
                    ..Config::default()
                },
            )
            .unwrap();
            let mut st = client.open_stream().await.unwrap();
            let sid = st.id();
            // Send a frame of size INITIAL_WINDOW + 1024 (> config.max_stream_window, <= grown window).
            let big_len = (INITIAL_WINDOW as usize) + 1024;
            let big = vec![0x5Au8; big_len];
            let hdr = FrameHeader::new(FrameType::Data, flags::FIN, sid, big_len as u32).encode();
            let ack = FrameHeader::new(FrameType::WindowUpdate, flags::ACK, sid, 0).encode();
            let mut syn = [0u8; 12];
            raw_peer.read_exact(&mut syn).await.unwrap();
            raw_peer.write_all(&ack).await.unwrap();
            // Wait briefly for client reader_loop to establish the stream, then grow window.
            tokio::time::sleep(Duration::from_millis(10)).await;
            st.grow_window(INITIAL_WINDOW * 2);
            let writer = tokio::spawn(async move {
                let mut wu = [0u8; 12];
                raw_peer.read_exact(&mut wu).await.unwrap();
                raw_peer.write_all(&hdr).await.unwrap();
                raw_peer.write_all(&big).await.unwrap();
            });
            let mut got = Vec::with_capacity(big_len);
            st.read_to_end(&mut got).await.unwrap();
            writer.await.unwrap();
            assert_eq!(got.len(), big_len);
            assert!(got.iter().all(|&b| b == 0x5A));
            client.close();
        }

        // 5. reset() in LocalClose emits RST immediately so peer read/write aborts promptly.
        {
            let (client, server) = duplex_pair(
                Config {
                    keep_alive: Duration::ZERO,
                    ..Config::default()
                },
                Config {
                    keep_alive: Duration::ZERO,
                    ..Config::default()
                },
            );
            let mut cs = client.open_stream().await.unwrap();
            let mut ss = server.accept_stream().await.unwrap();
            cs.write_all(b"req").await.unwrap();
            cs.shutdown().await.unwrap(); // LocalClose
            let mut req = Vec::new();
            ss.read_to_end(&mut req).await.unwrap();
            assert_eq!(req, b"req");

            // Now abort from LocalClose via reset(); peer must observe ConnectionReset immediately.
            cs.reset();
            let write_res = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Err(e) = ss.write_all(b"reply-chunk").await {
                        return e;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("peer did not observe RST from LocalClose");
            assert_eq!(write_res.kind(), io::ErrorKind::ConnectionReset);
            client.close();
            server.close();
        }

        // 6. SYN|FIN still sends ACK on accept so opener's inflight_syns never deadlocks.
        {
            let (client, server) = duplex_pair(
                Config {
                    keep_alive: Duration::ZERO,
                    accept_backlog: 4,
                    ..Config::default()
                },
                Config {
                    keep_alive: Duration::ZERO,
                    accept_backlog: 4,
                    ..Config::default()
                },
            );
            let mut held_server = Vec::new();
            // Open 8 streams (> accept_backlog=4) that half-close immediately before server replies.
            for _ in 0..8 {
                let mut cs = client.open_stream().await.unwrap();
                cs.shutdown().await.unwrap();
                let ss = server.accept_stream().await.unwrap();
                // Keep server stream open (not writing/closing yet); accept's WindowUpdate must carry ACK.
                held_server.push((cs, ss));
            }
            drop(held_server);
            client.close();
            server.close();
        }
    }

    #[tokio::test]
    async fn close_sends_accepted_writes_and_fins_then_ends_the_transport() {
        // The pipe holds one frame, so all the others are still queued at the close.
        const STREAMS: usize = 40;
        let (a, b) = tokio::io::duplex(MAX_FRAME);
        let client = YamuxSession::client(a, Config::default()).unwrap();
        let server = YamuxSession::server(b, Config::default()).unwrap();
        let mut pairs = Vec::new();
        for _ in 0..STREAMS {
            let near = client.open_stream().await.unwrap();
            pairs.push((near, server.accept_stream().await.unwrap()));
        }
        for (i, (near, _)) in pairs.iter_mut().enumerate() {
            near.write_all(&vec![i as u8; MIN_FRAME]).await.unwrap();
            near.close_write();
        }
        client.close();
        assert!(client.is_closed());

        for (i, (_, far)) in pairs.iter_mut().enumerate() {
            let mut got = Vec::new();
            far.read_to_end(&mut got).await.unwrap();
            assert_eq!(got, vec![i as u8; MIN_FRAME]);
        }
        assert!(server.closed().await.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn close_gives_up_on_a_peer_that_takes_nothing() {
        let (a, mut peer) = tokio::io::duplex(16);
        let client = YamuxSession::client(a, Config::default()).unwrap();
        let mut stream = client.open_stream().await.unwrap();
        stream.write_all(b"never read").await.unwrap();
        client.close();

        tokio::time::sleep(CLOSE_DRAIN_TIMEOUT * 2).await;
        let mut got = Vec::new();
        peer.read_to_end(&mut got).await.unwrap();
        assert_eq!(got.len(), 16, "the transport must be gone, not draining");
    }

    #[test]
    fn stream_implements_async_read_write_send_unpin() {
        fn assert_stream<T: AsyncRead + AsyncWrite + Send + Unpin + 'static>() {}
        assert_stream::<YamuxStream>();
    }
}
