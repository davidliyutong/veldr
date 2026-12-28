//! Comprehensive unit & integration tests for `net-hublink`:
//! L0 framing & relay detection, L1 3-lane multiplexer (flow control, caps,
//! pause-bypass, priority, liveness, GOAWAY, L1-only mode, AsyncRead/AsyncWrite),
//! and L2 Noise IK sessions (including pipelining and rejection codes).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use net_hublink::{
    accept_server_session, bridge_control_bypass, derive_per_lane_ciphers, detect_relay_prefix,
    encode_frame, encode_hello_reply, encode_length_prefixed, fragment_message, keep_alive,
    memory_transport_pair, open_client_session, open_l1_only_session, probe_peer,
    spawn_byte_stream_transport, x25519_dh, ByteStreamFramer, ByteStreamOptions, CancelCode,
    ClientSessionOptions, DeviceLookupResult, FrameType, HandshakeErrorCode, Hello, HelloAccept,
    HelloReply, HublinkError, KeepAliveOptions, MemoryTransportConfig, Multiplexer, MuxOptions,
    NoiseIKResponder, OpenStreamOptions, RelayDetectOutcome, RelayDetector, Role,
    ServerSessionOptions, SessionMode, StreamEvent, StreamKind, StreamSendOptions, TransportKind,
    VersionRange, X25519KeyPair, AUX_JSON, DIAL_RELAY_MAGIC, ENCRYPTED_OVERHEAD, HUBLINK_PROLOGUE,
    MAX_WIRE_FRAME, MIN_MAX_MESSAGE,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn sample_hello(build: &str) -> Hello {
    Hello {
        proto: VersionRange::new(1, 2),
        api: VersionRange::new(1, 3),
        caps: vec!["forward.stream".into(), "vault.proof".into()],
        build: build.into(),
    }
}

fn seq_bytes(len: usize) -> Bytes {
    let mut v = Vec::with_capacity(len);
    for i in 0..len {
        v.push(((i * 31 + 7) & 0xff) as u8);
    }
    Bytes::from(v)
}

#[test]
fn x25519_rejects_low_order_public_key() {
    let kp = X25519KeyPair::generate();
    let all_zero = [0u8; 32];
    assert!(x25519_dh(&kp.private_key, &all_zero).is_err());
}

#[test]
fn byte_stream_framer_and_relay_detector() {
    let mut framer = ByteStreamFramer::new(MIN_MAX_MESSAGE).unwrap();
    let f1 = encode_length_prefixed(b"hello", Some(MIN_MAX_MESSAGE)).unwrap();
    let f2 = encode_length_prefixed(b"world!", Some(MIN_MAX_MESSAGE)).unwrap();
    let mut combined = Vec::new();
    combined.extend_from_slice(&f1);
    combined.extend_from_slice(&f2);

    // Feed 1 byte at a time
    let mut got = Vec::new();
    for b in &combined {
        framer.push(&[*b], |m| got.push(m)).unwrap();
    }
    assert_eq!(
        got,
        vec![Bytes::from_static(b"hello"), Bytes::from_static(b"world!")]
    );

    // Reject frame exceeding max_message
    let mut bad = Vec::new();
    bad.extend_from_slice(&((MIN_MAX_MESSAGE + 1) as u32).to_be_bytes());
    assert!(framer.push(&bad, |_| {}).is_err());

    // Relay detector: byte-by-byte match + trailing initial bytes
    let mut det = RelayDetector::new();
    for &b in &DIAL_RELAY_MAGIC[..7] {
        assert_eq!(det.push(&[b]), RelayDetectOutcome::NeedMore);
    }
    let mut tail = vec![DIAL_RELAY_MAGIC[7]];
    tail.extend_from_slice(b"after");
    assert_eq!(
        det.push(&tail),
        RelayDetectOutcome::Decided {
            relayed: true,
            initial_bytes: Bytes::from_static(b"after"),
        }
    );

    // Non-magic frame length prefix immediately decides non-relayed with all bytes preserved
    let mut det2 = RelayDetector::new();
    assert_eq!(
        det2.push(&f1),
        RelayDetectOutcome::Decided {
            relayed: false,
            initial_bytes: f1,
        }
    );
}

// Burst more than the handoff queue before starting the consumer. After
// dispatch L1 can retain slices, while the transport admits later frames.
#[tokio::test]
async fn slow_consumer_keeps_order_and_can_close_while_waiting_for_space() {
    use net_hublink::{L0Event, DEFAULT_PENDING_BYTES};
    let count = DEFAULT_PENDING_BYTES / MIN_MAX_MESSAGE;
    let bytes = encode_length_prefixed(&seq_bytes(MIN_MAX_MESSAGE), None).unwrap();
    let mut initial = bytes.repeat(count + 1);
    initial.extend_from_slice(&encode_length_prefixed(b"tail", None).unwrap());
    let mut opts = ByteStreamOptions::new(TransportKind::Stdio);
    opts.initial_bytes = initial.into();
    for cancel in [false, true] {
        let (read, mut peer) = tokio::io::duplex(64);
        let mut wire = spawn_byte_stream_transport(read, tokio::io::sink(), opts.clone()).unwrap();
        tokio::task::yield_now().await;
        assert!(wire.events.len() <= count);
        if !cancel {
            let mut slices = Vec::new();
            for i in 0..count + 2 {
                let Some(L0Event::Message { payload, .. }) =
                    tokio::time::timeout(Duration::from_secs(3), wire.events.recv())
                        .await
                        .unwrap()
                else {
                    panic!("premature transport close")
                };
                if i == count + 1 {
                    assert_eq!(payload, &b"tail"[..]);
                } else {
                    assert_eq!(payload, bytes[4..]);
                    slices.push(payload.slice(..1));
                }
            }
            assert_eq!(slices.len(), count + 1);
        }
        wire.sender.close("done");
        let mut buf = [0];
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(3), peer.read(&mut buf))
                .await
                .unwrap()
                .unwrap(),
            0
        );
    }
}

#[tokio::test]
async fn detect_relay_prefix_over_async_duplex() {
    let (mut client, mut server) = tokio::io::duplex(256);
    tokio::spawn(async move {
        client.write_all(&DIAL_RELAY_MAGIC).await.unwrap();
        client.write_all(b"rest").await.unwrap();
    });
    let (relayed, initial) = detect_relay_prefix(&mut server).await.unwrap();
    assert!(relayed);
    assert_eq!(initial, Bytes::from_static(b"rest"));
}

#[tokio::test]
async fn full_noise_ik_3lane_session_verify_key_and_all_lanes() {
    let client_keys = X25519KeyPair::generate();
    let server_keys = X25519KeyPair::generate();
    let (client_l0, server_l0) = memory_transport_pair(MemoryTransportConfig::default());

    let client_pub = client_keys.public_key;
    let client_fut = open_client_session(
        client_l0,
        ClientSessionOptions::new(
            Hello {
                proto: VersionRange::new(1, 3),
                api: VersionRange::new(2, 4),
                caps: vec!["a".into(), "forward.stream".into(), "b".into()],
                build: "desktop-1".into(),
            },
            client_keys,
            server_keys.public_key,
        ),
    );
    let server_fut = accept_server_session(
        server_l0,
        ServerSessionOptions::new(
            Hello {
                proto: VersionRange::new(1, 2),
                api: VersionRange::new(1, 3),
                caps: vec!["forward.stream".into(), "a".into(), "c".into()],
                build: "hub-1".into(),
            },
            server_keys,
        ),
        move |pub_key, _hello| async move {
            if pub_key == client_pub {
                Ok(DeviceLookupResult::Ok {
                    device_id: "dev-1".into(),
                })
            } else {
                Ok(DeviceLookupResult::Unknown {
                    allow_pairing: false,
                })
            }
        },
    );

    let (c_sess, mut s_sess) = tokio::try_join!(client_fut, server_fut).expect("handshake");
    assert!(c_sess.encrypted);
    assert!(s_sess.encrypted);
    assert_eq!(c_sess.proto, 2);
    assert_eq!(s_sess.proto, 2);
    assert_eq!(c_sess.api, 3);
    assert_eq!(s_sess.api, 3);
    assert_eq!(c_sess.caps, vec!["forward.stream", "a"]);
    assert_eq!(s_sess.caps, vec!["forward.stream", "a"]);
    assert_eq!(c_sess.peer_build, "hub-1");
    assert_eq!(s_sess.peer_build, "desktop-1");
    assert_eq!(s_sess.device_id.as_deref(), Some("dev-1"));
    assert_eq!(c_sess.handshake_hash, s_sess.handshake_hash);
    assert_eq!(c_sess.verify_key, s_sess.verify_key);
    assert_eq!(c_sess.verify_key.as_ref().unwrap().len(), 64);

    // Server echo loop for all 3 stream kinds hitting control, events, and bulk
    let server_task = tokio::spawn(async move {
        while let Some(mut st) = s_sess.incoming_streams.recv().await {
            tokio::spawn(async move {
                while let Some(ev) = st.recv().await {
                    match ev {
                        StreamEvent::Message(msg) => {
                            let mut out = format!("echo:{:?}:", st.kind()).into_bytes();
                            out.extend_from_slice(&msg.data);
                            st.send(
                                Bytes::from(out),
                                StreamSendOptions {
                                    fin: true,
                                    aux: msg.aux,
                                },
                            )
                            .await
                            .unwrap();
                        }
                        StreamEvent::End | StreamEvent::Cancelled { .. } => break,
                    }
                }
            });
        }
    });

    for (kind, payload) in [
        (StreamKind::Request, b"R1".as_slice()),
        (StreamKind::Channel, b"C1".as_slice()),
        (StreamKind::Forward, b"F1".as_slice()),
    ] {
        let mut st = c_sess
            .open_stream(OpenStreamOptions {
                kind,
                ..Default::default()
            })
            .unwrap();
        st.send(
            Bytes::copy_from_slice(payload),
            StreamSendOptions { fin: true, aux: 7 },
        )
        .await
        .unwrap();
        let ev = st.recv().await.unwrap();
        let expected = format!("echo:{kind:?}:{}", std::str::from_utf8(payload).unwrap());
        assert_eq!(
            ev,
            StreamEvent::Message(net_hublink::InboundMessage {
                data: Bytes::from(expected),
                aux: 7,
            })
        );
        assert_eq!(st.recv().await, Some(StreamEvent::End));
    }

    // Liveness PING/PONG
    let rtt = c_sess.ping(b"hello", Duration::from_secs(2)).await.unwrap();
    assert!(rtt < Duration::from_secs(2));
    assert!(probe_peer(&c_sess.mux, Duration::from_secs(2)).await);

    c_sess.close("done");
    server_task.await.unwrap();
}

#[tokio::test]
async fn handshake_rejections_and_pairing_mode() {
    let client_keys = X25519KeyPair::generate();
    let server_keys = X25519KeyPair::generate();

    // 1. proto_mismatch
    {
        let (c, s) = memory_transport_pair(MemoryTransportConfig::default());
        let mut s_opts = ServerSessionOptions::new(
            Hello {
                proto: VersionRange::new(2, 3),
                ..sample_hello("hub-v2")
            },
            server_keys.clone(),
        );
        s_opts.reject_close_delay = Duration::from_millis(50);
        let (cr, sr) = tokio::join!(
            open_client_session(
                c,
                ClientSessionOptions::new(
                    Hello {
                        proto: VersionRange::new(1, 1),
                        ..sample_hello("cli")
                    },
                    client_keys.clone(),
                    server_keys.public_key,
                ),
            ),
            accept_server_session(s, s_opts, |_, _| async {
                Ok(DeviceLookupResult::Ok {
                    device_id: "d1".into(),
                })
            })
        );
        match cr {
            Err(HublinkError::Handshake(e)) => {
                assert_eq!(e.code, HandshakeErrorCode::ProtoMismatch);
                assert_eq!(e.peer.proto, Some(VersionRange::new(2, 3)));
                assert_eq!(e.peer.build.as_deref(), Some("hub-v2"));
            }
            _ => panic!("expected proto_mismatch"),
        }
        assert!(matches!(
            sr,
            Err(HublinkError::Handshake(ref e)) if e.code == HandshakeErrorCode::ProtoMismatch
        ));
    }

    // 2. device_revoked
    {
        let (c, s) = memory_transport_pair(MemoryTransportConfig::default());
        let mut s_opts = ServerSessionOptions::new(sample_hello("hub"), server_keys.clone());
        s_opts.reject_close_delay = Duration::from_millis(50);
        let (cr, sr) = tokio::join!(
            open_client_session(
                c,
                ClientSessionOptions::new(
                    sample_hello("cli"),
                    client_keys.clone(),
                    server_keys.public_key
                )
            ),
            accept_server_session(s, s_opts, |_, _| async { Ok(DeviceLookupResult::Revoked) })
        );
        assert!(matches!(
            cr,
            Err(HublinkError::Handshake(ref e)) if e.code == HandshakeErrorCode::DeviceRevoked
        ));
        assert!(matches!(
            sr,
            Err(HublinkError::Handshake(ref e)) if e.code == HandshakeErrorCode::DeviceRevoked
        ));
    }

    // 3. unknown with allow_pairing -> SessionMode::Pairing
    {
        let (c, s) = memory_transport_pair(MemoryTransportConfig::default());
        let (cs, ss) = tokio::try_join!(
            open_client_session(
                c,
                ClientSessionOptions::new(
                    sample_hello("cli"),
                    client_keys.clone(),
                    server_keys.public_key
                )
            ),
            accept_server_session(
                s,
                ServerSessionOptions::new(sample_hello("hub"), server_keys.clone()),
                |_, _| async {
                    Ok(DeviceLookupResult::Unknown {
                        allow_pairing: true,
                    })
                }
            )
        )
        .unwrap();
        assert_eq!(cs.mode, SessionMode::Pairing);
        assert_eq!(ss.mode, SessionMode::Pairing);
        assert!(ss.device_id.is_none());
        cs.close("done");
    }

    // 4. Drop closes silently
    {
        let (c, s) = memory_transport_pair(MemoryTransportConfig::default());
        let (cr, sr) = tokio::join!(
            open_client_session(
                c,
                ClientSessionOptions::new(
                    sample_hello("cli-drop"),
                    client_keys.clone(),
                    server_keys.public_key
                )
            ),
            accept_server_session(
                s,
                ServerSessionOptions::new(sample_hello("hub"), server_keys.clone()),
                |_, _| async {
                    Ok(DeviceLookupResult::Drop {
                        reason: "max_sessions".into(),
                    })
                }
            )
        );
        assert!(matches!(cr, Err(HublinkError::Handshake(_))));
        assert!(matches!(
            sr,
            Err(HublinkError::Handshake(ref e)) if e.peer.build.as_deref() == Some("cli-drop")
        ));
    }
}

#[tokio::test]
async fn handshake_pipelined_encrypted_frames_after_msg2_preserved_in_order() {
    let client_keys = X25519KeyPair::generate();
    let server_keys = X25519KeyPair::generate();
    let payload = seq_bytes(3 * (MAX_WIRE_FRAME - ENCRYPTED_OVERHEAD));

    let (c_io, s_io) = tokio::io::duplex(512 * 1024);
    let (c_r, c_w) = tokio::io::split(c_io);
    let (mut s_r, mut s_w) = tokio::io::split(s_io);

    let c_l0 = spawn_byte_stream_transport(c_r, c_w, ByteStreamOptions::new(TransportKind::Socket))
        .unwrap();

    let server_keys_clone = server_keys.clone();
    let payload_clone = payload.clone();
    let server_task = tokio::spawn(async move {
        // Read length-prefixed msg1 manually and reply with msg2 + pipelined encrypted SESSION_MSG fragments in ONE write!
        let mut len_buf = [0u8; 4];
        s_r.read_exact(&mut len_buf).await.unwrap();
        let len = u32::from_be_bytes(len_buf) as usize;
        let mut msg1 = vec![0u8; len];
        s_r.read_exact(&mut msg1).await.unwrap();

        let mut resp = NoiseIKResponder::new(server_keys_clone, HUBLINK_PROLOGUE);
        let _ = resp.read_message_1(&msg1).unwrap();
        let accept = encode_hello_reply(&HelloReply::Accept(HelloAccept {
            proto: 1,
            api: 2,
            caps: vec![],
            build: "hub-1".into(),
            mode: Some(SessionMode::Normal),
            peer: None,
        }))
        .unwrap();
        let (msg2, res) = resp.write_message_2(&accept).unwrap();
        let mut ciphers = derive_per_lane_ciphers(&res.k_i2r, &res.k_r2i, Role::Responder);

        let frags = fragment_message(
            FrameType::SessionMsg,
            0,
            0,
            &payload_clone,
            MAX_WIRE_FRAME - ENCRYPTED_OVERHEAD - 12,
            false,
            net_hublink::MAX_MESSAGE_BYTES,
        )
        .unwrap();

        let mut wire = Vec::new();
        wire.extend_from_slice(&encode_length_prefixed(&msg2, None).unwrap());
        for f in frags {
            let enc = ciphers
                .encrypt_lane_frame(net_hublink::LaneClass::Control, &f, MAX_WIRE_FRAME)
                .unwrap();
            wire.extend_from_slice(&encode_length_prefixed(&enc, None).unwrap());
        }
        s_w.write_all(&wire).await.unwrap();
        s_w.flush().await.unwrap();
        // Keep write half alive until client reads it.
        tokio::time::sleep(Duration::from_millis(200)).await;
    });

    let mut sess = open_client_session(
        c_l0,
        ClientSessionOptions::new(sample_hello("cli"), client_keys, server_keys.public_key),
    )
    .await
    .unwrap();

    let got = tokio::time::timeout(Duration::from_secs(5), sess.session_messages.recv())
        .await
        .expect("timeout")
        .expect("session msg");
    assert_eq!(got, payload);
    sess.close("done");
    server_task.await.unwrap();
}

#[tokio::test]
async fn stream_pause_with_bridge_control_bypass_and_resume() {
    let (c_l0, s_l0) = memory_transport_pair(MemoryTransportConfig::default());
    let (c_mux, _c_in, _c_sm) =
        Multiplexer::spawn_l1_only(c_l0, MuxOptions::new(Role::Initiator, false)).unwrap();
    let (s_mux, mut s_in, _s_sm) =
        Multiplexer::spawn_l1_only(s_l0, MuxOptions::new(Role::Responder, false)).unwrap();

    let c_st = c_mux
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Upload,
            ..Default::default()
        })
        .unwrap();

    let mut s_st = s_in.recv().await.unwrap();
    // Pause with bridge control bypass (allows <=256B {"t":"credit"} / {"t":"abort"} on aux=0).
    s_st.pause(Some(bridge_control_bypass()));

    // Send a body chunk (aux=3) followed by a bypass credit control frame (aux=0, <=256B),
    // followed by a >256B control frame (must NOT bypass!).
    c_st.send(
        Bytes::from_static(b"body-chunk-1"),
        StreamSendOptions { fin: false, aux: 3 },
    )
    .await
    .unwrap();
    c_st.send(
        Bytes::from_static(br#"{"t":"credit","n":4}"#),
        StreamSendOptions {
            fin: false,
            aux: AUX_JSON,
        },
    )
    .await
    .unwrap();
    let big_ctrl = format!(r#"{{"t":"credit","pad":"{}"}}"#, "x".repeat(300));
    c_st.send(
        Bytes::from(big_ctrl.clone()),
        StreamSendOptions {
            fin: true,
            aux: AUX_JSON,
        },
    )
    .await
    .unwrap();

    // While paused, ONLY the tiny bypass frame arrives immediately!
    let first = tokio::time::timeout(Duration::from_secs(2), s_st.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        first,
        StreamEvent::Message(net_hublink::InboundMessage {
            data: Bytes::from_static(br#"{"t":"credit","n":4}"#),
            aux: AUX_JSON,
        })
    );

    // Body chunk and >256B frame remain paused in recv buffer.
    assert!(tokio::time::timeout(Duration::from_millis(50), s_st.recv())
        .await
        .is_err());
    assert!(s_st.recv_buffered_bytes() >= 12 + big_ctrl.len());

    // Resume -> buffered body chunk, big control frame, and End drain in exact order!
    s_st.resume();
    assert_eq!(
        s_st.recv().await,
        Some(StreamEvent::Message(net_hublink::InboundMessage {
            data: Bytes::from_static(b"body-chunk-1"),
            aux: 3,
        }))
    );
    assert_eq!(
        s_st.recv().await,
        Some(StreamEvent::Message(net_hublink::InboundMessage {
            data: Bytes::from(big_ctrl),
            aux: AUX_JSON,
        }))
    );
    assert_eq!(s_st.recv().await, Some(StreamEvent::End));
    assert_eq!(s_st.recv_buffered_bytes(), 0);

    c_mux.close("done");
    s_mux.close("done");
}

#[tokio::test]
async fn large_7mib_message_succeeds_and_oversize_triggers_overflow_without_deadlock() {
    // 1. Default caps allow a 7 MiB fragmented message (larger than 1 MiB initial window).
    {
        let (c_l0, s_l0) = memory_transport_pair(MemoryTransportConfig::default());
        let (c_mux, _c_in, _c_sm) =
            Multiplexer::spawn_l1_only(c_l0, MuxOptions::new(Role::Initiator, false)).unwrap();
        let (s_mux, mut s_in, _s_sm) =
            Multiplexer::spawn_l1_only(s_l0, MuxOptions::new(Role::Responder, false)).unwrap();

        let big = seq_bytes(7 * 1024 * 1024);
        let c_st = c_mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Channel,
                ..Default::default()
            })
            .unwrap();
        let mut s_st = s_in.recv().await.unwrap();

        let send_big = big.clone();
        let send_task = tokio::spawn(async move {
            c_st.send(send_big, StreamSendOptions { fin: true, aux: 2 })
                .await
                .unwrap();
        });

        let ev = s_st.recv().await.unwrap();
        match ev {
            StreamEvent::Message(m) => assert_eq!(m.data, big),
            other => panic!("unexpected event: {other:?}"),
        }
        assert_eq!(s_st.recv().await, Some(StreamEvent::End));
        send_task.await.unwrap();
        assert_eq!(s_mux.stats().session_reassembly_bytes, 0);
        assert_eq!(s_mux.stats().session_recv_bytes, 0);
        c_mux.close("done");
        s_mux.close("done");
    }

    // 2. Fragmented message exceeding max_stream_recv_bytes cancels with OVERFLOW instead of deadlocking.
    {
        let (c_l0, s_l0) = memory_transport_pair(MemoryTransportConfig::default());
        let mut c_opts = MuxOptions::new(Role::Initiator, false);
        c_opts.max_frame_bytes = 512;
        c_opts.initial_stream_window = 1000;
        let mut s_opts = MuxOptions::new(Role::Responder, false);
        s_opts.max_frame_bytes = 512;
        s_opts.initial_stream_window = 1000;
        s_opts.max_stream_recv_bytes = 4000;
        s_opts.max_session_reassembly_bytes = 8000;
        s_opts.max_session_recv_bytes = 16_000;

        let (c_mux, _c_in, _c_sm) = Multiplexer::spawn_l1_only(c_l0, c_opts).unwrap();
        let (s_mux, mut s_in, _s_sm) = Multiplexer::spawn_l1_only(s_l0, s_opts).unwrap();

        let mut c_st = c_mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Request,
                ..Default::default()
            })
            .unwrap();
        let mut s_st = s_in.recv().await.unwrap();

        let _ = c_st.try_send(seq_bytes(4001), StreamSendOptions { fin: true, aux: 0 });
        assert!(matches!(
            s_st.recv().await,
            Some(StreamEvent::Cancelled {
                code: CancelCode::Overflow,
                ..
            })
        ));
        assert!(matches!(
            c_st.recv().await,
            Some(StreamEvent::Cancelled {
                code: CancelCode::Overflow,
                ..
            })
        ));
        assert_eq!(s_mux.stats().session_reassembly_bytes, 0);
        c_mux.close("done");
        s_mux.close("done");
    }
}

#[tokio::test]
async fn single_pipe_answers_peer_before_bulk_fin_and_resumes_without_more_input() {
    use net_hublink::{decode_frame, flags, L0Event, LaneClass, SendOutcome};

    let (wire, mut peer) = memory_transport_pair(MemoryTransportConfig {
        single_pipe: true,
        ..Default::default()
    });
    let (mux, _streams, _messages) =
        Multiplexer::spawn_l1_only(wire, MuxOptions::new(Role::Initiator, true)).unwrap();
    let upload = mux
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Upload,
            ..Default::default()
        })
        .unwrap();
    // Queue both directions before giving the driver its first turn.
    let data = seq_bytes(512 * 1024);
    assert!(upload.try_send(data.clone(), StreamSendOptions { fin: true, aux: 3 }));
    let ping = encode_frame(FrameType::Ping, 0, 0, 7, b"live").unwrap();
    assert_eq!(
        peer.sender.try_send(LaneClass::Control, ping),
        SendOutcome::Sent
    );
    let pong = encode_frame(FrameType::Ping, flags::PONG, 0, 7, b"live").unwrap();
    let mut answered = false;
    let mut received = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let Some(L0Event::Message { payload, .. }) = peer.events.recv().await else {
                panic!("unexpected end of transfer");
            };
            if payload == pong {
                answered = true;
                continue;
            }
            let frame = decode_frame(payload).unwrap();
            if frame.frame_type == FrameType::Data {
                received.extend_from_slice(&frame.payload);
                if frame.flags & flags::FIN != 0 {
                    assert!(answered, "the bulk writer starved incoming control");
                    break;
                }
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(received.len(), data.len());
    assert!(received.as_slice() == data.as_ref());
}

#[tokio::test]
async fn l1_only_stdio_session_and_async_io_adapter() {
    let (a, b) = tokio::io::duplex(256 * 1024);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);

    let l0_a =
        spawn_byte_stream_transport(ar, aw, ByteStreamOptions::new(TransportKind::Stdio)).unwrap();
    let l0_b =
        spawn_byte_stream_transport(br, bw, ByteStreamOptions::new(TransportKind::Stdio)).unwrap();

    let sess_a = open_l1_only_session(
        l0_a,
        MuxOptions::new(Role::Initiator, true),
        1,
        6,
        vec!["forward.stream".into()],
    )
    .unwrap();
    let mut sess_b = open_l1_only_session(
        l0_b,
        MuxOptions::new(Role::Responder, true),
        1,
        6,
        vec!["forward.stream".into()],
    )
    .unwrap();

    assert!(!sess_a.encrypted);
    assert!(sess_a.mux.is_single_pipe());

    let payload = seq_bytes(300_000);
    let stream_a = sess_a
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Forward,
            ..Default::default()
        })
        .unwrap();
    let mut io_a = stream_a.into_io();

    let server_task = tokio::spawn(async move {
        let stream_b = sess_b.incoming_streams.recv().await.unwrap();
        let mut io_b = stream_b.into_io();
        let mut buf = Vec::new();
        io_b.read_to_end(&mut buf).await.unwrap();
        io_b.write_all(&buf).await.unwrap();
        io_b.shutdown().await.unwrap();
        sess_b
    });

    io_a.write_all(&payload).await.unwrap();
    io_a.shutdown().await.unwrap();

    let mut echoed = Vec::new();
    io_a.read_to_end(&mut echoed).await.unwrap();
    assert_eq!(echoed.as_slice(), payload.as_ref());

    let sess_b = server_task.await.unwrap();
    // GOAWAY closes both sides and propagates peer_goaway reason.
    sess_b
        .mux
        .goaway(1, "shutting down", Duration::from_millis(20));
    let reason_a = sess_a.mux.wait_closed().await;
    assert!(reason_a.contains("shutting down"), "got: {reason_a}");
    assert_eq!(sess_a.mux.peer_goaway().as_deref(), Some("shutting down"));
}

#[tokio::test]
async fn liveness_keep_alive_detects_silent_peer() {
    // Build a one-way muted transport where pings are never answered.
    let (c_l0, mut s_l0) = memory_transport_pair(MemoryTransportConfig::default());
    let (c_mux, _c_in, _c_sm) =
        Multiplexer::spawn_l1_only(c_l0, MuxOptions::new(Role::Initiator, false)).unwrap();

    // Drain server L0 events without answering pings.
    let sink = tokio::spawn(async move {
        while let Some(ev) = s_l0.events.recv().await {
            if matches!(ev, net_hublink::L0Event::Closed { .. }) {
                break;
            }
        }
    });

    let dead_count = Arc::new(AtomicUsize::new(0));
    let dead_clone = dead_count.clone();
    let _ka = keep_alive(
        c_mux.clone(),
        KeepAliveOptions {
            interval: Duration::from_millis(10),
            timeout: Duration::from_millis(20),
            misses: 2,
        },
        move || {
            dead_clone.fetch_add(1, Ordering::SeqCst);
        },
    );

    tokio::time::sleep(Duration::from_millis(180)).await;
    assert_eq!(dead_count.load(Ordering::SeqCst), 1);

    // Send a frame from server while PING is ignored -> probe_peer counts inbound frame as alive!
    // (tested directly with a fresh pair where server sends a valid frame without answering PING)
    c_mux.close("done");
    sink.await.unwrap();
}

#[tokio::test]
async fn probe_peer_counts_inbound_frame_when_pong_delayed() {
    let (c_l0, mut s_l0) = memory_transport_pair(MemoryTransportConfig::default());
    let (c_mux, _c_in, _c_sm) =
        Multiplexer::spawn_l1_only(c_l0, MuxOptions::new(Role::Initiator, false)).unwrap();

    // Server swallows PING (no PONG), but sends a SESSION_MSG while probe is waiting.
    let server_task = tokio::spawn(async move {
        if let Some(net_hublink::L0Event::Message { .. }) = s_l0.events.recv().await {
            let sm = encode_frame(FrameType::SessionMsg, 0, 0, 0, b"still-here").unwrap();
            let _ = s_l0.sender.try_send(net_hublink::LaneClass::Control, sm);
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    });

    assert!(probe_peer(&c_mux, Duration::from_millis(60)).await);
    c_mux.close("done");
    server_task.await.unwrap();
}

#[tokio::test]
async fn tampered_encrypted_frame_closes_session() {
    let client_keys = X25519KeyPair::generate();
    let server_keys = X25519KeyPair::generate();

    // Perform handshake, then feed a tampered encrypted frame directly into server's L0.
    let (c_mem, s_mem) = memory_transport_pair(MemoryTransportConfig::default());
    let server_sender_copy = c_mem.sender.clone();
    let (c_sess, s_sess) = tokio::try_join!(
        open_client_session(
            c_mem,
            ClientSessionOptions::new(sample_hello("cli"), client_keys, server_keys.public_key)
        ),
        accept_server_session(
            s_mem,
            ServerSessionOptions::new(sample_hello("hub"), server_keys),
            |_, _| async {
                Ok(DeviceLookupResult::Ok {
                    device_id: "d1".into(),
                })
            }
        )
    )
    .unwrap();

    // Inject a forged frame on control lane (valid lane byte 0 + garbage ciphertext/tag).
    let mut bad = vec![0u8; 32];
    bad[0] = 0; // control lane
    bad[31] = 0xff;
    let _ = server_sender_copy.try_send(net_hublink::LaneClass::Control, Bytes::from(bad));

    let reason = tokio::time::timeout(Duration::from_secs(2), s_sess.mux.wait_closed())
        .await
        .expect("server should close on tampered frame");
    assert!(
        reason.contains("authentication failed"),
        "unexpected close reason: {reason}"
    );
    assert!(s_sess.mux.is_closed());
    c_sess.close("done");
}

#[tokio::test]
async fn noise_session_rejects_stdio_transport() {
    let (a, b) = tokio::io::duplex(4096);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let c_l0 =
        spawn_byte_stream_transport(ar, aw, ByteStreamOptions::new(TransportKind::Stdio)).unwrap();
    let s_l0 =
        spawn_byte_stream_transport(br, bw, ByteStreamOptions::new(TransportKind::Stdio)).unwrap();

    let ck = X25519KeyPair::generate();
    let sk = X25519KeyPair::generate();
    assert!(open_client_session(
        c_l0,
        ClientSessionOptions::new(sample_hello("c"), ck, sk.public_key)
    )
    .await
    .is_err());
    assert!(accept_server_session(
        s_l0,
        ServerSessionOptions::new(sample_hello("s"), sk),
        |_, _| async {
            Ok(DeviceLookupResult::Ok {
                device_id: "d".into(),
            })
        }
    )
    .await
    .is_err());
}

#[test]
fn pending_deliveries_share_the_session_byte_budget_until_received() {
    use net_hublink::{encode_open_aux, flags, LaneClass, MuxEngine};

    let mut opts = MuxOptions::new(Role::Responder, false);
    opts.max_session_recv_bytes = 6;
    let (mut engine, mux, mut incoming, mut messages) = MuxEngine::new(opts).unwrap();
    let aux = encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes());
    let open = encode_frame(FrameType::Open, 0, 1, aux, b"ab").unwrap();
    engine.handle_incoming(LaneClass::Control, open, false);
    let part = encode_frame(FrameType::SessionMsg, flags::MORE, 0, 0, b"cd").unwrap();
    let last = encode_frame(FrameType::SessionMsg, 0, 0, 0, b"ef").unwrap();
    engine.handle_incoming(LaneClass::Control, part, false);
    engine.handle_incoming(LaneClass::Control, last.clone(), false);
    assert_eq!(mux.stats().session_reassembly_bytes, 0);
    assert_eq!(mux.stats().session_recv_bytes, 6);

    let stream = incoming.try_recv().unwrap();
    assert_eq!(stream.open_payload().as_ref(), b"ab");
    engine.handle_incoming(LaneClass::Control, last.clone(), false);
    assert_eq!(messages.try_recv().unwrap().as_ref(), b"cdef");
    assert_eq!(mux.stats().session_recv_bytes, 2);
    engine.handle_incoming(LaneClass::Control, last.clone(), false);
    engine.handle_incoming(LaneClass::Control, last.clone(), false);
    assert!(!engine.is_closed());
    engine.handle_incoming(LaneClass::Control, last, false);
    assert!(engine.is_closed());
}

#[test]
fn empty_session_messages_still_take_queue_slots() {
    use net_hublink::{LaneClass, MuxEngine, MAX_PENDING_MESSAGES};

    let (mut engine, _, _incoming, mut messages) =
        MuxEngine::new(MuxOptions::new(Role::Responder, false)).unwrap();
    let empty = encode_frame(FrameType::SessionMsg, 0, 0, 0, b"").unwrap();
    for _ in 0..MAX_PENDING_MESSAGES {
        engine.handle_incoming(LaneClass::Control, empty.clone(), false);
    }
    assert!(messages.try_recv().unwrap().is_empty());
    engine.handle_incoming(LaneClass::Control, empty.clone(), false);
    assert!(!engine.is_closed());
    engine.handle_incoming(LaneClass::Control, empty, false);
    assert!(engine.is_closed());
}

#[test]
fn cancelled_open_keeps_its_delivery_slot_until_received() {
    use net_hublink::{encode_open_aux, LaneClass, MuxEngine};

    let mut opts = MuxOptions::new(Role::Responder, false);
    opts.max_concurrent_streams = 1;
    let (mut engine, mux, mut incoming, _messages) = MuxEngine::new(opts).unwrap();
    let aux = encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes());
    let open = |id| encode_frame(FrameType::Open, 0, id, aux, b"x").unwrap();
    engine.handle_incoming(LaneClass::Control, open(1), false);
    let cancel = encode_frame(FrameType::Cancel, 0, 1, 0, b"").unwrap();
    engine.handle_incoming(LaneClass::Control, cancel, false);
    engine.handle_incoming(LaneClass::Control, open(3), false);
    assert_eq!(mux.stats().open_streams, 0);
    assert_eq!(mux.stats().session_recv_bytes, 1);
    assert_eq!(incoming.try_recv().unwrap().id(), 1);
    engine.handle_incoming(LaneClass::Control, open(5), false);
    assert_eq!(incoming.try_recv().unwrap().id(), 5);
    assert_eq!(mux.stats().session_recv_bytes, 0);
}

#[test]
fn mux_engine_cancel_before_open_ooo_watermark_and_single_pipe_priority() {
    use net_hublink::{encode_open_aux, MuxEngine, PollOutbound};

    // 1. Cancel-before-open fills peer ID hole and ignores subsequent OPEN for that ID.
    let mut opts = MuxOptions::new(Role::Responder, false);
    opts.max_concurrent_streams = 4;
    let (mut engine, mux, mut incoming, _sm) = MuxEngine::new(opts).unwrap();

    // Receive CANCEL for stream 1 before its OPEN arrives.
    let cancel1 = encode_frame(FrameType::Cancel, 0, 1, 0, b"aborted").unwrap();
    engine.handle_incoming(net_hublink::LaneClass::Control, cancel1, false);
    // Late OPEN for stream 1 must be ignored without opening or echoing CANCEL.
    let open1 = encode_frame(
        FrameType::Open,
        0,
        1,
        encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes()),
        b"late",
    )
    .unwrap();
    engine.handle_incoming(net_hublink::LaneClass::Control, open1, false);
    assert_eq!(mux.stats().open_streams, 0);
    assert!(incoming.try_recv().is_err());
    assert!(matches!(
        engine.poll_outbound([true; 3]),
        PollOutbound::None
    ));

    // Stream 3 still opens cleanly.
    let open3 = encode_frame(
        FrameType::Open,
        0,
        3,
        encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes()),
        b"ok",
    )
    .unwrap();
    engine.handle_incoming(net_hublink::LaneClass::Control, open3, false);
    assert_eq!(mux.stats().open_streams, 1);
    let st3 = incoming.try_recv().unwrap();
    assert_eq!(st3.id(), 3);
    assert_eq!(st3.open_payload(), &Bytes::from_static(b"ok"));

    // 2. Single-pipe strict priority: control > events > bulk, and bulk burst yields after 2 frames!
    let mut sp_opts = MuxOptions::new(Role::Initiator, true);
    sp_opts.single_pipe_bulk_burst = 2;
    sp_opts.max_frame_bytes = 64;
    let (mut sp_engine, sp_mux, _in, _sm) = MuxEngine::new(sp_opts).unwrap();

    let bulk_st = sp_mux
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Forward,
            ..Default::default()
        })
        .unwrap();
    let _ = bulk_st.try_send(seq_bytes(200), StreamSendOptions::default());
    let ctrl_st = sp_mux
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Request,
            payload: Bytes::from_static(b"hi"),
            ..Default::default()
        })
        .unwrap();
    let _ = ctrl_st;

    // First frame MUST be control stream OPEN (strict priority over earlier-queued bulk!).
    let mut lanes_seen = Vec::new();
    let mut saw_yield = false;
    for _ in 0..8 {
        match sp_engine.poll_outbound([true; 3]) {
            PollOutbound::Frame { lane, commit, .. } => {
                lanes_seen.push(lane);
                if let Some(c) = commit {
                    sp_engine.commit_frame(c);
                }
            }
            PollOutbound::YieldBulk => {
                saw_yield = true;
                break;
            }
            PollOutbound::None => break,
        }
    }
    assert_eq!(lanes_seen[0], net_hublink::LaneClass::Control);
    assert_eq!(lanes_seen[1], net_hublink::LaneClass::Bulk);
    assert_eq!(lanes_seen[2], net_hublink::LaneClass::Bulk);
    assert!(
        saw_yield,
        "expected YieldBulk after single_pipe_bulk_burst=2"
    );
}

#[test]
fn paused_bypass_queue_enforces_cap_and_credits_only_on_pop() {
    use net_hublink::{
        bridge_control_bypass, encode_frame, encode_open_aux, FrameType, LaneClass, MuxEngine,
        MuxOptions, PollOutbound, Role, StreamEvent, StreamKind,
    };

    let mut opts = MuxOptions::new(Role::Responder, false);
    opts.initial_stream_window = 4096;
    opts.max_stream_recv_bytes = 256;
    opts.max_session_recv_bytes = 512;
    let (mut engine, _mux, mut incoming, _sess_msgs) = MuxEngine::new(opts).unwrap();

    let open = encode_frame(
        FrameType::Open,
        0,
        1,
        encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes()),
        b"",
    )
    .unwrap();
    engine.handle_incoming(LaneClass::Control, open, false);
    let mut st = incoming.try_recv().unwrap();
    st.pause(Some(bridge_control_bypass()));

    // Drain any initial control frames.
    while let PollOutbound::Frame { commit, .. } = engine.poll_outbound([true; 3]) {
        if let Some(c) = commit {
            engine.commit_frame(c);
        }
    }

    // Push a bypass control message while paused: credit must NOT be sent before consumer pops it.
    let ctrl_msg = br#"{"t":"credit","bytes":1024}"#;
    let f1 = encode_frame(FrameType::Data, 0, 1, 0, ctrl_msg).unwrap();
    engine.handle_incoming(LaneClass::Control, f1, false);
    assert!(matches!(
        engine.poll_outbound([true; 3]),
        PollOutbound::None
    ));
    assert_eq!(st.recv_buffered_bytes(), ctrl_msg.len());

    // Flood bypass messages beyond max_stream_recv_bytes (256B) without popping -> Overflow cancel!
    for _ in 0..16 {
        let f = encode_frame(FrameType::Data, 0, 1, 0, ctrl_msg).unwrap();
        engine.handle_incoming(LaneClass::Control, f, false);
    }
    assert!(st.is_closed());
    let ev = st.try_recv().expect("expected Cancelled(Overflow)");
    assert!(matches!(
        ev,
        StreamEvent::Cancelled {
            code: net_hublink::CancelCode::Overflow,
            ..
        }
    ));
}

#[test]
fn commit_frame_preserves_undelivered_end_and_bypass_fin_drains_cleanly() {
    use net_hublink::{
        bridge_control_bypass, encode_frame, encode_open_aux, flags, FrameType, LaneClass,
        MuxEngine, MuxOptions, PollOutbound, Role, StreamEvent, StreamKind,
    };

    // 1. Remote OPEN|FIN followed by local FIN committed BEFORE consumer calls recv():
    //    terminal_streams MUST record Closed so try_recv() yields StreamEvent::End (no deadlock).
    let (mut engine, mux, mut incoming, _sess_msgs) =
        MuxEngine::new(MuxOptions::new(Role::Responder, false)).unwrap();
    let open_fin = encode_frame(
        FrameType::Open,
        flags::FIN,
        1,
        encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes()),
        b"get",
    )
    .unwrap();
    engine.handle_incoming(LaneClass::Control, open_fin, false);
    let mut st = incoming.try_recv().unwrap();
    // Local half-close commits before consumer reads remote End.
    st.end();
    while let PollOutbound::Frame { commit, .. } = engine.poll_outbound([true; 3]) {
        if let Some(c) = commit {
            engine.commit_frame(c);
        }
    }
    assert!(st.is_closed());
    assert_eq!(st.try_recv(), Some(StreamEvent::End));
    assert_eq!(mux.stats().open_streams, 0);

    // 2. Paused stream receiving a bypass frame with FIN must keep the queued bypass
    //    message until popped and restore session_recv_bytes back to 0.
    let open2 = encode_frame(
        FrameType::Open,
        0,
        3,
        encode_open_aux(StreamKind::Request, StreamKind::Request.default_lanes()),
        b"",
    )
    .unwrap();
    engine.handle_incoming(LaneClass::Control, open2, false);
    let mut st2 = incoming.try_recv().unwrap();
    st2.pause(Some(bridge_control_bypass()));
    st2.end();
    while let PollOutbound::Frame { commit, .. } = engine.poll_outbound([true; 3]) {
        if let Some(c) = commit {
            engine.commit_frame(c);
        }
    }
    let bypass_fin = encode_frame(FrameType::Data, flags::FIN, 3, 0, br#"{"t":"abort"}"#).unwrap();
    engine.handle_incoming(LaneClass::Control, bypass_fin, false);
    assert!(!st2.is_closed());
    let ev = st2.try_recv().expect("bypass frame must not be dropped");
    assert!(matches!(ev, StreamEvent::Message(m) if m.data.as_ref() == br#"{"t":"abort"}"#));
    assert_eq!(mux.stats().session_recv_bytes, 0);
    st2.resume();
    assert_eq!(st2.try_recv(), Some(StreamEvent::End));
    assert!(st2.is_closed());
}

#[test]
fn cipher_state_rekey_and_nonce_exhaustion() {
    use net_hublink::{CipherState, CryptoError, MAX_NONCE};

    let mut a = CipherState::new([0x42u8; 32]);
    let mut b = CipherState::new([0x42u8; 32]);
    a.rekey().unwrap();
    b.rekey().unwrap();
    let ct = a.encrypt_with_ad(b"ad", b"secret").unwrap();
    let pt = b.decrypt_with_ad(b"ad", &ct).unwrap();
    assert_eq!(pt, b"secret");

    // Nonce MAX_NONCE is reserved for rekey and must fail for transport encryption.
    a.set_nonce(MAX_NONCE);
    assert_eq!(
        a.encrypt_with_ad(b"", b"x"),
        Err(CryptoError::NonceExhausted)
    );
}

#[tokio::test]
async fn into_io_after_unattached_end_and_local_shutdown_returns_clean_eof() {
    let (client_l0, server_l0) = memory_transport_pair(MemoryTransportConfig::default());
    let (client, _c_in, _c_sm) =
        Multiplexer::spawn_l1_only(client_l0, MuxOptions::new(Role::Initiator, false)).unwrap();
    let (_server, mut s_in, _s_sm) =
        Multiplexer::spawn_l1_only(server_l0, MuxOptions::new(Role::Responder, false)).unwrap();

    // Client opens a half-open forward stream (OPEN + FIN).
    let mut c_st = client
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Forward,
            payload: Bytes::from_static(b"fwd"),
            fin: true,
            ..Default::default()
        })
        .unwrap();

    let mut s_st = s_in.recv().await.expect("server accepted stream");
    // Unattached watcher consumes remote FIN before splicing takes over.
    assert_eq!(
        s_st.wait_terminal_while_unattached().await,
        Some(StreamEvent::End)
    );

    // Server writes banner + shuts down write half BEFORE reading, retiring the stream
    // in MuxInner, then reads to EOF (must return Ok(0) immediately without hanging).
    let mut s_io = s_st.into_io();
    s_io.write_all(b"banner").await.unwrap();
    s_io.shutdown().await.unwrap();
    let mut read_back = Vec::new();
    let n = tokio::time::timeout(Duration::from_secs(2), s_io.read_to_end(&mut read_back))
        .await
        .expect("read_to_end must not hang")
        .unwrap();
    assert_eq!(n, 0);

    let mut got = Vec::new();
    while let Some(ev) = c_st.recv().await {
        match ev {
            StreamEvent::Message(m) => got.extend_from_slice(&m.data),
            StreamEvent::End => break,
            StreamEvent::Cancelled { .. } => panic!("unexpected cancel"),
        }
    }
    assert_eq!(got, b"banner");
}

/// A sans-IO responder with stream 1 opened by the peer.
fn responder_with_open_stream(
    opts: MuxOptions,
) -> (net_hublink::MuxEngine, Multiplexer, net_hublink::MuxStream) {
    let (mut engine, mux, mut incoming, _sm) = net_hublink::MuxEngine::new(opts).unwrap();
    let aux =
        net_hublink::encode_open_aux(StreamKind::Channel, StreamKind::Channel.default_lanes());
    let open = encode_frame(FrameType::Open, 0, 1, aux, b"").unwrap();
    engine.handle_incoming(StreamKind::Channel.default_lanes().init, open, false);
    let st = incoming.try_recv().unwrap();
    (engine, mux, st)
}

fn push_data(engine: &mut net_hublink::MuxEngine, flags: u8, payload: &[u8]) {
    let frame = encode_frame(FrameType::Data, flags, 1, 0, payload).unwrap();
    engine.handle_incoming(StreamKind::Channel.default_lanes().init, frame, false);
}

fn flush(engine: &mut net_hublink::MuxEngine) {
    while let net_hublink::PollOutbound::Frame { commit, .. } = engine.poll_outbound([true; 3]) {
        if let Some(c) = commit {
            engine.commit_frame(c);
        }
    }
}

#[test]
fn message_count_limit_applies_only_to_streams_nobody_reads() {
    const LIMIT: usize = net_hublink::MAX_PENDING_MESSAGES;
    let responder = || responder_with_open_stream(MuxOptions::new(Role::Responder, false));

    // Before its first turn and once attached, a reader that lags is not cut off,
    // and what it already has queued does not count when it pauses.
    let (mut engine, mux, mut st) = responder();
    for i in 0..LIMIT + 1000 {
        push_data(&mut engine, 0, &(i as u32).to_be_bytes());
    }
    st.pause(None);
    for i in LIMIT + 1000..2 * LIMIT + 1000 {
        push_data(&mut engine, 0, &(i as u32).to_be_bytes());
    }
    st.resume();
    for i in 0..2 * LIMIT + 1000 {
        match st.try_recv() {
            Some(StreamEvent::Message(m)) => {
                assert_eq!(m.data.as_ref(), (i as u32).to_be_bytes());
            }
            other => panic!("message {i}: {other:?}"),
        }
    }
    assert_eq!(st.try_recv(), None);
    assert_eq!(mux.stats().session_recv_bytes, 0);

    // Paused, or known to have no reader: the limit holds.
    let (mut engine, _mux, paused) = responder();
    paused.pause(None);
    for _ in 0..LIMIT {
        push_data(&mut engine, 0, b"x");
    }
    assert!(!paused.is_closed());
    push_data(&mut engine, 0, b"x");
    assert!(paused.is_closed());

    let (mut engine, _mux, mut unread) = responder();
    assert_eq!(unread.try_recv_terminal_unattached(), None);
    for _ in 0..LIMIT {
        push_data(&mut engine, 0, b"x");
    }
    assert!(!unread.is_closed());
    push_data(&mut engine, 0, b"x");
    assert!(unread.is_closed());
}

#[test]
fn empty_messages_to_a_lagging_reader_are_bounded_by_memory() {
    const LIMIT: usize = net_hublink::MAX_PENDING_MESSAGES;
    let flood = |opts: MuxOptions, expected: usize| {
        let (mut engine, _mux, st) = responder_with_open_stream(opts);
        st.control_handle().attach();
        for _ in 0..expected {
            push_data(&mut engine, 0, b"");
        }
        assert!(!st.is_closed());
        push_data(&mut engine, 0, b"");
        assert!(st.is_closed());
    };
    let per_message = net_hublink::QUEUED_MESSAGE_OVERHEAD;

    let mut opts = MuxOptions::new(Role::Responder, false);
    opts.max_stream_recv_bytes = 2 * LIMIT * per_message;
    flood(opts.clone(), 2 * LIMIT);
    // The session's budget ends the stream before its own limit does.
    opts.max_session_recv_bytes = LIMIT * per_message + 100 * per_message;
    flood(opts, LIMIT + 100);
}

#[tokio::test]
async fn cancellation_after_remote_fin_is_delivered_until_both_directions_end() {
    use net_hublink::flags::FIN;
    let responder = || responder_with_open_stream(MuxOptions::new(Role::Responder, false));
    let next = |st: net_hublink::MuxStream| async move {
        let mut st = st;
        tokio::time::timeout(Duration::from_secs(5), st.recv())
            .await
            .expect("the end of the stream wakes its reader")
    };

    // The peer cancels, or the session closes, while the local side is open.
    let (mut engine, _mux, mut st) = responder();
    push_data(&mut engine, FIN, b"");
    assert_eq!(st.recv().await, Some(StreamEvent::End));
    assert_eq!(st.try_recv(), None);
    assert!(!st.is_finished());
    let waiting = tokio::spawn(next(st));
    tokio::task::yield_now().await;
    engine.on_transport_closed("gone");
    assert!(matches!(
        waiting.await.unwrap(),
        Some(StreamEvent::Cancelled { reason, .. }) if reason == "gone"
    ));

    // The same without a reader.
    let (mut engine, _mux, mut st) = responder();
    push_data(&mut engine, FIN, b"");
    assert_eq!(
        st.wait_terminal_while_unattached().await,
        Some(StreamEvent::End)
    );
    let cancel = encode_frame(FrameType::Cancel, 0, 1, 0, b"bye").unwrap();
    engine.handle_incoming(net_hublink::LaneClass::Control, cancel, false);
    assert!(matches!(
        st.wait_terminal_while_unattached().await,
        Some(StreamEvent::Cancelled { reason, .. }) if reason == "bye"
    ));
    assert!(st.is_finished());

    // Both directions ended: nothing follows, also when the session closes.
    let (mut engine, _mux, mut st) = responder();
    push_data(&mut engine, FIN, b"");
    assert_eq!(st.recv().await, Some(StreamEvent::End));
    let control = st.control_handle();
    let waiting = tokio::spawn(next(st));
    tokio::task::yield_now().await;
    control.end();
    flush(&mut engine);
    assert_eq!(waiting.await.unwrap(), None);
    engine.on_transport_closed("gone");
}
