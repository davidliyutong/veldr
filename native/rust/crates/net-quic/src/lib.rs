//! Pure-Rust QUIC transport session (`quinn` + `rustls` + `rcgen`) for direct
//! Hub <-> Node UDP transport.
//!
//! Security & flow-control invariants:
//! - TLS 1.3 only, ALPN `b"agent-quic/1"`, zero CA trust store.
//! - Mutual SPKI SHA-256 pinning over ephemeral Ed25519 self-signed X.509
//!   certificates (`CN=agent-quic-ephemeral`, `now-1h..now+7d`, exactly 1 cert,
//!   constant-time SPKI SHA-256 match).
//! - Stream-0 one-time token authentication (`[u16be len][token]`, `1..=4096B`,
//!   `0x01` ACK, `2s` timeout).
//! - Single-shot UDP listener: disables listener config immediately after
//!   accepting one authenticated peer so no second peer can connect.
//! - Native async `QuicStream` implementing `tokio::io::{AsyncRead, AsyncWrite}`
//!   with direct QUIC flow-control backpressure and zero stdio framing.

pub mod auth;
pub mod crypto_provider;
pub mod error;
pub mod quinn_crypto;
pub mod session;
pub mod tls;

pub use auth::{AUTH_ACK_OK, AUTH_HANDSHAKE_TIMEOUT, MAX_TOKEN_BYTES};
pub use error::{
    is_crypto_error_code, CloseReason, QuicError, SpkiRejectReason, APP_ERR_AUTH_FAILED,
    APP_ERR_NORMAL_CLOSE, STREAM_ERR_RESET,
};
pub use session::{
    default_transport_config, DialConfig, ListenConfig, ListenInfo, QuicListener, QuicRecvStream,
    QuicSendStream, QuicSession, QuicStream, DEFAULT_ACCEPT_TIMEOUT, DEFAULT_DIAL_TIMEOUT,
    HANDSHAKE_IDLE_TIMEOUT, INITIAL_CONN_RECV_WINDOW, INITIAL_STREAM_RECV_WINDOW,
    KEEP_ALIVE_INTERVAL, MAX_CONCURRENT_BIDI_STREAMS, MAX_CONCURRENT_UNI_STREAMS,
    MAX_CONN_RECV_WINDOW, MAX_IDLE_TIMEOUT, MAX_STREAM_RECV_WINDOW,
};
pub use tls::{
    client_tls_config, extract_spki_sha256, parse_spki_sha256, server_tls_config, QuicIdentity,
    SpkiClientCertVerifier, SpkiServerCertVerifier, ALPN, EPHEMERAL_COMMON_NAME,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
    use std::time::Duration;

    use sha2::{Digest, Sha256};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn random_token() -> Vec<u8> {
        let mut buf = [0u8; 32];
        getrandom::getrandom(&mut buf).unwrap();
        hex::encode(buf).into_bytes()
    }

    async fn connect_loopback_pair() -> (QuicSession, QuicSession, ListenInfo, QuicIdentity) {
        let srv_id = QuicIdentity::generate().unwrap();
        let cli_id = QuicIdentity::generate().unwrap();
        let tok = random_token();

        let mut listen_cfg = ListenConfig::new(srv_id.clone(), cli_id.spki_sha256(), tok.clone());
        listen_cfg.bind = Some("127.0.0.1:0".to_string());
        listen_cfg.accept_timeout = Duration::from_secs(5);

        let listener = QuicListener::bind(listen_cfg).await.unwrap();
        let info = listener.info().clone();
        assert_ne!(info.port, 0);
        assert_eq!(info.spki_sha256, srv_id.spki_sha256_hex());

        let mut dial_cfg = DialConfig::new(info.addr, cli_id, srv_id.spki_sha256(), tok);
        dial_cfg.timeout = Duration::from_secs(5);

        let (srv_res, cli_res) = tokio::join!(listener.accept(), QuicSession::dial(dial_cfg));
        (srv_res.unwrap(), cli_res.unwrap(), info, srv_id)
    }

    #[test]
    fn cert_gen_spki_and_pem_roundtrip() {
        let id = QuicIdentity::generate().unwrap();
        assert_eq!(id.spki_sha256_hex().len(), 64);
        assert_eq!(id.spki_sha256_hex(), id.spki_sha256_hex().to_lowercase());

        // Check X.509 fields: CN=agent-quic-ephemeral, Ed25519 SPKI SHA-256.
        let cert_der = id.cert_der();
        let (_, cert) = x509_parser::parse_x509_certificate(cert_der.as_ref()).unwrap();
        let cn = cert
            .subject()
            .iter_common_name()
            .next()
            .unwrap()
            .as_str()
            .unwrap();
        assert_eq!(cn, EPHEMERAL_COMMON_NAME);
        let expected_digest = Sha256::digest(cert.public_key().raw);
        assert_eq!(expected_digest.as_slice(), id.spki_sha256().as_slice());

        // PEM roundtrip preserves exact SPKI SHA-256.
        let (cert_pem, key_pem) = id.to_pem().unwrap();
        let loaded = QuicIdentity::from_pem(&cert_pem, &key_pem).unwrap();
        assert_eq!(loaded.spki_sha256(), id.spki_sha256());
        assert_eq!(loaded.spki_sha256_hex(), id.spki_sha256_hex());

        // Case-insensitive parse_spki_sha256 & invalid inputs.
        assert_eq!(
            parse_spki_sha256(&id.spki_sha256_hex().to_uppercase()).unwrap(),
            id.spki_sha256()
        );
        for bad in [
            "",
            "abcd",
            &"z".repeat(64),
            &format!("{}00", id.spki_sha256_hex()),
        ] {
            let err = parse_spki_sha256(bad).unwrap_err();
            assert_eq!(err.code(), "invalid_spki");
        }

        // PEM containing two certificates must be rejected.
        let double_pem = format!("{cert_pem}\n{cert_pem}");
        assert!(QuicIdentity::from_pem(&double_pem, &key_pem).is_err());
    }

    #[tokio::test]
    async fn spki_mismatch_rejected_both_directions() {
        // 1. Client pins wrong server SPKI -> client gets spki_mismatch.
        {
            let srv_id = QuicIdentity::generate().unwrap();
            let cli_id = QuicIdentity::generate().unwrap();
            let wrong_id = QuicIdentity::generate().unwrap();
            let tok = random_token();

            let mut listen_cfg =
                ListenConfig::new(srv_id.clone(), cli_id.spki_sha256(), tok.clone());
            listen_cfg.bind = Some("127.0.0.1:0".to_string());
            listen_cfg.accept_timeout = Duration::from_secs(2);
            let listener = QuicListener::bind(listen_cfg).await.unwrap();
            let addr = listener.info().addr;

            let mut dial_cfg = DialConfig::new(addr, cli_id, wrong_id.spki_sha256(), tok);
            dial_cfg.timeout = Duration::from_secs(3);

            let srv_task = tokio::spawn(listener.accept());
            let cli_err = QuicSession::dial(dial_cfg)
                .await
                .err()
                .expect("dial must fail");
            assert_eq!(cli_err.code(), "spki_mismatch", "got err: {cli_err}");
            srv_task.abort();
        }

        // 2. Unauthorized client with wrong SPKI is rejected while legitimate client still connects!
        {
            let srv_id = QuicIdentity::generate().unwrap();
            let good_cli_id = QuicIdentity::generate().unwrap();
            let bad_cli_id = QuicIdentity::generate().unwrap();
            let tok = random_token();

            let mut listen_cfg =
                ListenConfig::new(srv_id.clone(), good_cli_id.spki_sha256(), tok.clone());
            listen_cfg.bind = Some("127.0.0.1:0".to_string());
            listen_cfg.accept_timeout = Duration::from_secs(5);
            let listener = QuicListener::bind(listen_cfg).await.unwrap();
            let addr = listener.info().addr;

            let srv_task = tokio::spawn(listener.accept());

            let mut bad_dial = DialConfig::new(addr, bad_cli_id, srv_id.spki_sha256(), tok.clone());
            bad_dial.timeout = Duration::from_secs(3);
            let bad_err = QuicSession::dial(bad_dial)
                .await
                .err()
                .expect("bad client must fail");
            assert_eq!(bad_err.code(), "spki_mismatch", "got err: {bad_err}");

            // Legitimate client still connects cleanly (bad client did not DoS listener).
            let mut good_dial = DialConfig::new(addr, good_cli_id, srv_id.spki_sha256(), tok);
            good_dial.timeout = Duration::from_secs(5);
            let cli_sess = QuicSession::dial(good_dial).await.unwrap();
            let srv_sess = srv_task.await.unwrap().unwrap();
            cli_sess.close_graceful("done");
            srv_sess.close_graceful("done");
        }
    }

    #[tokio::test]
    async fn wrong_and_late_token_rejected() {
        // 1. Wrong token rejected on both server and client with auth_failed.
        {
            let srv_id = QuicIdentity::generate().unwrap();
            let cli_id = QuicIdentity::generate().unwrap();

            let mut listen_cfg =
                ListenConfig::new(srv_id.clone(), cli_id.spki_sha256(), random_token());
            listen_cfg.bind = Some("127.0.0.1:0".to_string());
            listen_cfg.accept_timeout = Duration::from_secs(5);
            let listener = QuicListener::bind(listen_cfg).await.unwrap();
            let addr = listener.info().addr;

            let mut dial_cfg = DialConfig::new(addr, cli_id, srv_id.spki_sha256(), random_token());
            dial_cfg.timeout = Duration::from_secs(5);

            let (srv_res, cli_res) = tokio::join!(listener.accept(), QuicSession::dial(dial_cfg));
            let srv_err = srv_res.err().expect("server must reject bad token");
            let cli_err = cli_res.err().expect("client must see auth rejection");
            assert_eq!(srv_err.code(), "auth_failed", "srv_err: {srv_err}");
            assert_eq!(cli_err.code(), "auth_failed", "cli_err: {cli_err}");
        }

        // 2. Late token (client completes TLS with pinned SPKI, never opens stream 0) -> server times out in 2s.
        {
            let srv_id = QuicIdentity::generate().unwrap();
            let cli_id = QuicIdentity::generate().unwrap();

            let mut listen_cfg =
                ListenConfig::new(srv_id.clone(), cli_id.spki_sha256(), random_token());
            listen_cfg.bind = Some("127.0.0.1:0".to_string());
            listen_cfg.accept_timeout = Duration::from_secs(5);
            let listener = QuicListener::bind(listen_cfg).await.unwrap();
            let addr = listener.info().addr;

            // Raw quinn client completing TLS handshake without ever sending stream-0 token.
            let tls_cfg = client_tls_config(&cli_id, srv_id.spki_sha256(), None).unwrap();
            let quic_crypto =
                quinn_crypto::PureQuicClientConfig::new(std::sync::Arc::new(tls_cfg)).unwrap();
            let mut client_cfg = quinn::ClientConfig::new(std::sync::Arc::new(quic_crypto));
            client_cfg.transport_config(std::sync::Arc::new(default_transport_config()));

            let udp = UdpSocket::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)).unwrap();
            let mut ep = quinn::Endpoint::new(
                quinn::EndpointConfig::new(std::sync::Arc::new(
                    quinn_crypto::PureHmacKey::random().unwrap(),
                )),
                None,
                udp,
                quinn::default_runtime().unwrap(),
            )
            .unwrap();
            ep.set_default_client_config(client_cfg);

            let srv_task = tokio::spawn(listener.accept());
            let raw_conn = ep
                .connect(addr, EPHEMERAL_COMMON_NAME)
                .unwrap()
                .await
                .unwrap();

            let srv_err = srv_task
                .await
                .unwrap()
                .err()
                .expect("server must reject late token");
            assert_eq!(srv_err.code(), "auth_failed", "srv_err: {srv_err}");

            // Peer should see APP_ERR_AUTH_FAILED (0x1001).
            let closed = CloseReason::from_quinn(&raw_conn.closed().await);
            assert!(
                matches!(
                    closed,
                    CloseReason::AppError { code, .. } if code == u64::from(APP_ERR_AUTH_FAILED)
                ),
                "expected APP_ERR_AUTH_FAILED, got {closed:?}"
            );
            ep.close(quinn_proto::VarInt::from_u32(0), b"done");
        }
    }

    #[tokio::test]
    async fn single_shot_listener_rejects_second_peer() {
        let (srv, cli, info, srv_id) = connect_loopback_pair().await;

        // Second peer dialing the same UDP addr must be rejected immediately (or time out).
        let intruder_id = QuicIdentity::generate().unwrap();
        let mut intruder_cfg =
            DialConfig::new(info.addr, intruder_id, srv_id.spki_sha256(), random_token());
        intruder_cfg.timeout = Duration::from_millis(500);
        let intruder_err = QuicSession::dial(intruder_cfg)
            .await
            .err()
            .expect("second peer must be rejected");
        assert!(
            matches!(intruder_err.code(), "dial_failed" | "dial_timeout"),
            "unexpected intruder error: {intruder_err}"
        );

        // Original session continues working cleanly after intruder rejection.
        let mut cs = cli.open_stream().await.unwrap();
        cs.write_all(b"still-alive").await.unwrap();
        cs.finish().unwrap();

        let mut ss = srv.accept_stream().await.unwrap();
        let mut got = Vec::new();
        ss.read_to_end(&mut got).await.unwrap();
        assert_eq!(got, b"still-alive");

        cli.close_graceful("done");
        srv.close_graceful("done");
    }

    #[tokio::test]
    async fn concurrent_bidirectional_streams_both_initiators() {
        let (srv, cli, _, _) = connect_loopback_pair().await;
        const STREAMS_PER_SIDE: usize = 16;

        let echo_server = |sess: QuicSession| {
            tokio::spawn(async move {
                for _ in 0..STREAMS_PER_SIDE {
                    let mut st = sess.accept_stream().await.unwrap();
                    tokio::spawn(async move {
                        let mut data = Vec::new();
                        st.read_to_end(&mut data).await.unwrap();
                        let mut reply = b"echo:".to_vec();
                        reply.extend_from_slice(&data);
                        st.write_all(&reply).await.unwrap();
                        st.finish().unwrap();
                    });
                }
            })
        };

        let srv_echo = echo_server(srv.clone());
        let cli_echo = echo_server(cli.clone());

        let run_side = |tag: &'static str, sess: QuicSession| {
            tokio::spawn(async move {
                let mut set = tokio::task::JoinSet::new();
                for i in 0..STREAMS_PER_SIDE {
                    let s = sess.clone();
                    set.spawn(async move {
                        let mut st = s.open_stream().await.unwrap();
                        let msg = format!("{tag}-stream-{i:02}-payload");
                        st.write_all(msg.as_bytes()).await.unwrap();
                        st.finish().unwrap();
                        let mut got = Vec::new();
                        st.read_to_end(&mut got).await.unwrap();
                        assert_eq!(got, format!("echo:{msg}").as_bytes());
                    });
                }
                while let Some(r) = set.join_next().await {
                    r.unwrap();
                }
            })
        };

        let (r1, r2, r3, r4) = tokio::join!(
            run_side("cli", cli.clone()),
            run_side("srv", srv.clone()),
            srv_echo,
            cli_echo,
        );
        r1.unwrap();
        r2.unwrap();
        r3.unwrap();
        r4.unwrap();

        cli.close_graceful("done");
        srv.close_graceful("done");
    }

    #[tokio::test]
    async fn half_close_fin_preserves_reverse_direction() {
        let (srv, cli, _, _) = connect_loopback_pair().await;

        let mut cs = cli.open_stream().await.unwrap();
        cs.write_all(b"request-body").await.unwrap();
        cs.shutdown().await.unwrap(); // AsyncWrite::shutdown sends FIN

        let mut ss = srv.accept_stream().await.unwrap();
        let mut req = Vec::new();
        ss.read_to_end(&mut req).await.unwrap();
        assert_eq!(req, b"request-body");

        // Server writes response AFTER receiving client FIN.
        ss.write_all(b"response-after-fin").await.unwrap();
        ss.finish().unwrap();

        let mut resp = Vec::new();
        cs.read_to_end(&mut resp).await.unwrap();
        assert_eq!(resp, b"response-after-fin");

        cli.close_graceful("done");
        srv.close_graceful("done");
    }

    #[tokio::test]
    async fn stream_reset_isolates_sibling_stream() {
        let (srv, cli, _, _) = connect_loopback_pair().await;

        let mut cli_a = cli.open_stream().await.unwrap();
        cli_a.write_all(b"A-initial").await.unwrap();
        let mut srv_a = srv.accept_stream().await.unwrap();
        let mut head = [0u8; 9];
        srv_a.read_exact(&mut head).await.unwrap();
        assert_eq!(&head, b"A-initial");

        let mut cli_b = cli.open_stream().await.unwrap();
        cli_b.write_all(b"B-hello").await.unwrap();
        let mut srv_b = srv.accept_stream().await.unwrap();
        let mut b_head = [0u8; 7];
        srv_b.read_exact(&mut b_head).await.unwrap();
        assert_eq!(&b_head, b"B-hello");

        // Reset stream A.
        cli_a.reset(STREAM_ERR_RESET);
        let mut tmp = [0u8; 16];
        let err = srv_a.read(&mut tmp).await.unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::ConnectionReset);

        // Stream B continues completely uninterrupted.
        srv_b.write_all(b"B-reply").await.unwrap();
        srv_b.finish().unwrap();
        let mut b_reply = Vec::new();
        cli_b.read_to_end(&mut b_reply).await.unwrap();
        assert_eq!(b_reply, b"B-reply");

        cli.close_graceful("done");
        srv.close_graceful("done");
    }

    #[tokio::test]
    async fn large_transfer_and_native_backpressure() {
        let (srv, cli, _, _) = connect_loopback_pair().await;

        const TOTAL: usize = 8 << 20; // 8 MiB
        let payload: Vec<u8> = (0..TOTAL).map(|i| ((i * 31) ^ (i >> 7)) as u8).collect();
        let want_sum = Sha256::digest(&payload);

        let mut cs = cli.open_stream().await.unwrap();
        let send_payload = payload.clone();
        let sender = tokio::spawn(async move {
            cs.write_all(&send_payload).await.unwrap();
            cs.finish().unwrap();
        });

        let mut ss = srv.accept_stream().await.unwrap();
        let mut hasher = Sha256::new();
        let mut received = 0usize;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = ss.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            received += n;
        }

        sender.await.unwrap();
        assert_eq!(received, TOTAL);
        assert_eq!(hasher.finalize().as_slice(), want_sum.as_slice());

        cli.close_graceful("done");
        srv.close_graceful("done");
    }

    #[tokio::test]
    async fn accept_timeout_releases_udp_socket_and_dual_stack_default_bind() {
        let srv_id = QuicIdentity::generate().unwrap();
        let peer_id = QuicIdentity::generate().unwrap();

        // Explicit loopback bind + short timeout releases port for immediate rebind.
        let mut listen_cfg =
            ListenConfig::new(srv_id.clone(), peer_id.spki_sha256(), random_token());
        listen_cfg.bind = Some("127.0.0.1:0".to_string());
        listen_cfg.accept_timeout = Duration::from_millis(120);
        let listener = QuicListener::bind(listen_cfg).await.unwrap();
        let bound_addr = listener.info().addr;

        let err = listener.accept().await.err().expect("must time out");
        assert_eq!(err.code(), "accept_timeout");

        // UDP socket is released immediately.
        let rebound = UdpSocket::bind(bound_addr).expect("UDP port must be released");
        drop(rebound);

        // Default bind (None -> [::]:0 dual-stack fallback to 0.0.0.0:0) works cleanly.
        let default_cfg = ListenConfig::new(srv_id, peer_id.spki_sha256(), random_token());
        let default_listener = QuicListener::bind(default_cfg).await.unwrap();
        assert_ne!(default_listener.info().port, 0);
        drop(default_listener);
    }

    #[tokio::test]
    async fn graceful_close_propagates_reason_to_peer() {
        let (srv, cli, _, _) = connect_loopback_pair().await;
        cli.close_graceful("done");
        let reason = tokio::time::timeout(Duration::from_secs(3), srv.closed())
            .await
            .expect("server should observe graceful close");
        assert_eq!(reason, CloseReason::Normal("done".to_string()));
        assert_eq!(reason.as_reason_string(), "done");
    }

    #[test]
    fn verifier_rejects_multi_cert_chains_and_mismatched_spki() {
        use rustls::client::danger::ServerCertVerifier;
        use rustls::server::danger::ClientCertVerifier;
        use rustls::SignatureScheme;
        use rustls_pki_types::{ServerName, UnixTime};

        let id_a = QuicIdentity::generate().unwrap();
        let id_b = QuicIdentity::generate().unwrap();
        let provider = crypto_provider::pure_crypto_provider();
        let sni = ServerName::try_from(EPHEMERAL_COMMON_NAME).unwrap();
        let now = UnixTime::now();

        let srv_verifier = SpkiServerCertVerifier::new(id_a.spki_sha256(), provider.clone(), None);
        assert_eq!(
            srv_verifier.supported_verify_schemes(),
            vec![SignatureScheme::ED25519]
        );
        // Single matching cert succeeds.
        assert!(srv_verifier
            .verify_server_cert(&id_a.cert_der(), &[], &sni, &[], now)
            .is_ok());
        // Multi-cert chain rejected even when leaf matches.
        assert!(srv_verifier
            .verify_server_cert(&id_a.cert_der(), &[id_b.cert_der()], &sni, &[], now)
            .is_err());
        // Mismatched SPKI rejected.
        assert!(srv_verifier
            .verify_server_cert(&id_b.cert_der(), &[], &sni, &[], now)
            .is_err());

        let cli_verifier = SpkiClientCertVerifier::new(id_a.spki_sha256(), provider, None);
        assert!(cli_verifier.client_auth_mandatory());
        assert_eq!(
            cli_verifier.supported_verify_schemes(),
            vec![SignatureScheme::ED25519]
        );
        assert!(cli_verifier
            .verify_client_cert(&id_a.cert_der(), &[], now)
            .is_ok());
        assert!(cli_verifier
            .verify_client_cert(&id_a.cert_der(), &[id_b.cert_der()], now)
            .is_err());
        assert!(cli_verifier
            .verify_client_cert(&id_b.cert_der(), &[], now)
            .is_err());
    }

    #[tokio::test]
    async fn paused_large_stream_backpressures_without_stalling_sibling() {
        let (srv, cli, _, _) = connect_loopback_pair().await;

        // Open Stream A and push 20 MiB (> 16 MiB stream_receive_window) while server does NOT read A.
        let mut cli_a = cli.open_stream().await.unwrap();
        cli_a.write_all(b"seed").await.unwrap();
        let mut srv_a = srv.accept_stream().await.unwrap();
        let mut seed = [0u8; 4];
        srv_a.read_exact(&mut seed).await.unwrap();
        assert_eq!(&seed, b"seed");

        const FLOOD_BYTES: usize = 20 << 20;
        let sender_a = tokio::spawn(async move {
            let chunk = vec![0xab; 64 * 1024];
            let mut remaining = FLOOD_BYTES;
            while remaining > 0 {
                let n = remaining.min(chunk.len());
                cli_a.write_all(&chunk[..n]).await.unwrap();
                remaining -= n;
            }
            cli_a.finish().unwrap();
        });

        // Give Stream A time to saturate the 16 MiB per-stream window and block on backpressure.
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(
            !sender_a.is_finished(),
            "sender A should be backpressured by 16 MiB stream receive window"
        );

        // Sibling Stream B opens and exchanges data cleanly while Stream A is stalled!
        let mut cli_b = cli.open_stream().await.unwrap();
        cli_b.write_all(b"ping-b").await.unwrap();
        cli_b.finish().unwrap();

        let mut srv_b = tokio::time::timeout(Duration::from_secs(3), srv.accept_stream())
            .await
            .expect("sibling accept must not stall")
            .unwrap();
        let mut b_in = Vec::new();
        srv_b.read_to_end(&mut b_in).await.unwrap();
        assert_eq!(b_in, b"ping-b");
        srv_b.write_all(b"pong-b").await.unwrap();
        srv_b.finish().unwrap();

        let mut b_out = Vec::new();
        cli_b.read_to_end(&mut b_out).await.unwrap();
        assert_eq!(b_out, b"pong-b");

        // Now drain Stream A and verify all 20 MiB arrive intact.
        let mut total_a = 0usize;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = srv_a.read(&mut buf).await.unwrap();
            if n == 0 {
                break;
            }
            total_a += n;
        }
        sender_a.await.unwrap();
        assert_eq!(total_a, FLOOD_BYTES);

        cli.close_graceful("done");
        srv.close_graceful("done");
    }

    #[tokio::test]
    async fn invalid_tokens_and_mismatched_pem_rejected() {
        let id_a = QuicIdentity::generate().unwrap();
        let id_b = QuicIdentity::generate().unwrap();
        let (cert_a, _) = id_a.to_pem().unwrap();
        let (_, key_b) = id_b.to_pem().unwrap();
        assert!(QuicIdentity::from_pem(&cert_a, &key_b).is_err());

        // Empty token rejected on bind and dial.
        let empty_listen = ListenConfig::new(id_a.clone(), id_b.spki_sha256(), Vec::new());
        let err = QuicListener::bind(empty_listen).await.err().unwrap();
        assert_eq!(err.code(), "invalid_token");

        let oversized_dial = DialConfig::new(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 1234),
            id_a,
            id_b.spki_sha256(),
            vec![b'x'; MAX_TOKEN_BYTES + 1],
        );
        let err = QuicSession::dial(oversized_dial).await.err().unwrap();
        assert_eq!(err.code(), "invalid_token");
    }

    #[test]
    fn stream_implements_async_read_write_send_unpin() {
        fn assert_stream<
            T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin + 'static,
        >() {
        }
        assert_stream::<QuicStream>();
    }
}
