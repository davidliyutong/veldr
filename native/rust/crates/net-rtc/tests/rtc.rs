//! Comprehensive unit & real localhost UDP loopback tests for `net-rtc`:
//! - Full Offerer <-> Answerer SDP + ICE + pure-Rust DTLS + SCTP + Noise IK + 3-lane L1 Mux
//! - In-place ICE restart preserving active L1 streams, Noise CipherStates, and DataChannels
//! - Failed connection grace timeout, recovery within grace, and re-arming
//! - Wrong channel rejection (unknown label, unordered/partial reliability) & single-channel close
//! - SCTP maxMessageSize negotiation (`0` clamp to 262144, custom 128 KiB, `< 65536` rejection)
//! - Remote ICE candidate queue cap (128 buffered before setRemoteDescription)
//! - Bulk flood backpressure with concurrent control lane responsiveness
//! - STUN/TURN URI parsing and real localhost STUN Binding srflx candidate gathering

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use bytes::Bytes;
use net_hublink::{
    ClientSessionOptions, DeviceLookupResult, Hello, LaneClass, OpenStreamOptions,
    ServerSessionOptions, StreamEvent, StreamKind, StreamSendOptions, VersionRange, X25519KeyPair,
};
use net_rtc::{
    parse_ice_servers, CoreAction, IceRestartPhase, RtcCore, RtcEvent, RtcHublinkSession,
    RtcIceCandidate, RtcIceServer, RtcPeer, RtcRole, RtcSessionConfig, RtcSessionDescription,
    SdpType, DEFAULT_MAX_MESSAGE_CAP, MIN_MAX_MESSAGE,
};
use str0m::channel::{ChannelConfig, Reliability};
use str0m::net::Protocol;
use str0m::Candidate;
use tokio::net::UdpSocket;

fn test_hello(build: &str) -> Hello {
    Hello {
        proto: VersionRange::new(1, 1),
        api: VersionRange::new(1, 6),
        caps: vec!["forward.stream".into(), "vault.proof".into()],
        build: build.into(),
    }
}

fn seq_bytes(len: usize) -> Bytes {
    let mut v = Vec::with_capacity(len);
    for i in 0..len {
        v.push(((i * 17 + 13) & 0xff) as u8);
    }
    Bytes::from(v)
}

/// Relays trickle ICE candidates and captures lifecycle events for a fused session.
fn spawn_event_relay(
    mut rx: tokio::sync::mpsc::UnboundedReceiver<RtcEvent>,
    peer_sig: net_rtc::RtcSignalingHandle,
    event_log_tx: tokio::sync::mpsc::UnboundedSender<RtcEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if let RtcEvent::IceCandidate {
                ref candidate,
                ref sdp_mid,
                sdp_mline_index,
                ref username_fragment,
            } = ev
            {
                if !candidate.is_empty() {
                    let _ = peer_sig
                        .add_ice_candidate(RtcIceCandidate {
                            candidate: candidate.clone(),
                            sdp_mid: sdp_mid.clone(),
                            sdp_mline_index,
                            username_fragment: username_fragment.clone(),
                        })
                        .await;
                }
            }
            let _ = event_log_tx.send(ev);
        }
    })
}

fn spawn_peer_event_relay(
    mut rx: tokio::sync::mpsc::UnboundedReceiver<RtcEvent>,
    peer_ctrl: net_rtc::RtcPeerControl,
    event_log_tx: tokio::sync::mpsc::UnboundedSender<RtcEvent>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(ev) = rx.recv().await {
            if let RtcEvent::IceCandidate {
                ref candidate,
                ref sdp_mid,
                sdp_mline_index,
                ref username_fragment,
            } = ev
            {
                if !candidate.is_empty() {
                    let _ = peer_ctrl
                        .add_ice_candidate(RtcIceCandidate {
                            candidate: candidate.clone(),
                            sdp_mid: sdp_mid.clone(),
                            sdp_mline_index,
                            username_fragment: username_fragment.clone(),
                        })
                        .await;
                }
            }
            let _ = event_log_tx.send(ev);
        }
    })
}

#[tokio::test]
async fn fused_loopback_full_stack_and_in_place_ice_restart() {
    let client_keys = X25519KeyPair::generate();
    let server_keys = X25519KeyPair::generate();
    let client_pub = client_keys.public_key;

    let mut offer_cfg = RtcSessionConfig::new(RtcRole::Offerer);
    offer_cfg.include_loopback = true;
    let mut answer_cfg = RtcSessionConfig::new(RtcRole::Answerer);
    answer_cfg.include_loopback = true;

    let offerer = RtcHublinkSession::start_client(
        offer_cfg,
        ClientSessionOptions::new(
            test_hello("desktop-rtc"),
            client_keys,
            server_keys.public_key,
        ),
    )
    .await
    .expect("start offerer");

    let answerer = RtcHublinkSession::start_server(
        answer_cfg,
        ServerSessionOptions::new(test_hello("hub-rtc"), server_keys),
        move |pk, _hello| async move {
            if pk == client_pub {
                Ok(DeviceLookupResult::Ok {
                    device_id: "rtc-dev-1".into(),
                })
            } else {
                Ok(DeviceLookupResult::Unknown {
                    allow_pairing: false,
                })
            }
        },
    )
    .await
    .expect("start answerer");

    let (off_ev_tx, mut off_ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let (ans_ev_tx, mut ans_ev_rx) = tokio::sync::mpsc::unbounded_channel();
    let off_relay = spawn_event_relay(offerer.events, answerer.signaling.clone(), off_ev_tx);
    let ans_relay = spawn_event_relay(answerer.events, offerer.signaling.clone(), ans_ev_tx);

    // Exchange SDP offer / answer over loopback signaling.
    let offer = offerer.signaling.create_offer(false).await.unwrap();
    assert_eq!(offer.sdp_type, SdpType::Offer);
    answerer
        .signaling
        .set_remote_description(offer)
        .await
        .unwrap();
    let answer = answerer.signaling.create_answer().await.unwrap();
    assert_eq!(answer.sdp_type, SdpType::Answer);
    offerer
        .signaling
        .set_remote_description(answer)
        .await
        .unwrap();

    // Wait for both fused HublinkSessions (WebRTC open + Noise IK handshake + L1 Mux ready!).
    let (c_sess, mut s_sess) = tokio::time::timeout(Duration::from_secs(15), async {
        let (cr, sr) = tokio::join!(offerer.session_rx, answerer.session_rx);
        (cr.unwrap().unwrap(), sr.unwrap().unwrap())
    })
    .await
    .expect("fused loopback handshake timed out");

    assert!(c_sess.encrypted);
    assert!(s_sess.encrypted);
    assert!(!c_sess.mux.is_single_pipe());
    assert_eq!(c_sess.handshake_hash, s_sess.handshake_hash);
    assert_eq!(c_sess.verify_key, s_sess.verify_key);
    assert_eq!(s_sess.device_id.as_deref(), Some("rtc-dev-1"));

    // Verify all 3 lanes (Request=control, Channel=events, Forward=bulk) BEFORE ICE restart,
    // and keep a persistent Forward stream open ACROSS the ICE restart!
    let persistent_bulk = c_sess
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Forward,
            payload: Bytes::from_static(b"persist-open"),
            ..Default::default()
        })
        .unwrap();
    let mut server_bulk =
        tokio::time::timeout(Duration::from_secs(5), s_sess.incoming_streams.recv())
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        server_bulk.open_payload(),
        &Bytes::from_static(b"persist-open")
    );

    persistent_bulk
        .send(
            Bytes::from_static(b"before-restart"),
            StreamSendOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        server_bulk.recv().await,
        Some(StreamEvent::Message(net_hublink::InboundMessage {
            data: Bytes::from_static(b"before-restart"),
            aux: 0,
        }))
    );

    // Record ICE ufrags before restart.
    let offer_ufrag_before = offerer.signaling.local_ice_ufrag().await.unwrap();
    let answer_ufrag_before = answerer.signaling.local_ice_ufrag().await.unwrap();

    // Drain any prior events before starting ICE restart.
    while off_ev_rx.try_recv().is_ok() {}
    while ans_ev_rx.try_recv().is_ok() {}

    // Perform IN-PLACE ICE restart!
    let restart_offer = offerer.signaling.ice_restart().await.unwrap();
    assert!(restart_offer.ice_restart);
    answerer
        .signaling
        .set_remote_description(restart_offer)
        .await
        .unwrap();
    let restart_answer = answerer.signaling.create_answer().await.unwrap();
    offerer
        .signaling
        .set_remote_description(restart_answer)
        .await
        .unwrap();

    // Wait for IceRestart { Started } and { Completed } on offerer without any Closed event!
    let mut saw_started = false;
    let mut saw_completed = false;
    tokio::time::timeout(Duration::from_secs(15), async {
        while !(saw_started && saw_completed) {
            match off_ev_rx.recv().await.unwrap() {
                RtcEvent::IceRestart {
                    phase: IceRestartPhase::Started,
                    ..
                } => saw_started = true,
                RtcEvent::IceRestart {
                    phase: IceRestartPhase::Completed,
                    ..
                } => saw_completed = true,
                RtcEvent::IceRestart {
                    phase: IceRestartPhase::Failed,
                    message,
                    ..
                } => panic!("ICE restart failed: {message:?}"),
                RtcEvent::Closed { reason } => {
                    panic!("offerer unexpectedly closed during ICE restart: {reason}")
                }
                _ => {}
            }
        }
    })
    .await
    .expect("ICE restart completion timed out");

    // Verify ICE credentials rotated on BOTH peers!
    let offer_ufrag_after = offerer.signaling.local_ice_ufrag().await.unwrap();
    let answer_ufrag_after = answerer.signaling.local_ice_ufrag().await.unwrap();
    assert_ne!(offer_ufrag_before, offer_ufrag_after);
    assert_ne!(answer_ufrag_before, answer_ufrag_after);

    // Verify the SAME pre-restart L1 bulk stream + Noise CipherState still delivers seamlessly!
    persistent_bulk
        .send(
            Bytes::from_static(b"after-restart-same-stream"),
            StreamSendOptions { fin: true, aux: 9 },
        )
        .await
        .unwrap();
    assert_eq!(
        server_bulk.recv().await,
        Some(StreamEvent::Message(net_hublink::InboundMessage {
            data: Bytes::from_static(b"after-restart-same-stream"),
            aux: 9,
        }))
    );
    assert_eq!(server_bulk.recv().await, Some(StreamEvent::End));

    // Verify control & events lanes also work seamlessly post-restart + PING/PONG!
    let rtt = c_sess
        .ping(b"post-restart", Duration::from_secs(5))
        .await
        .unwrap();
    assert!(rtt < Duration::from_secs(5));

    let mut ch = c_sess
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Channel,
            ..Default::default()
        })
        .unwrap();
    let server_ch = s_sess.incoming_streams.recv().await.unwrap();
    server_ch
        .send(
            Bytes::from_static(b"event-after-restart"),
            StreamSendOptions { fin: true, aux: 1 },
        )
        .await
        .unwrap();
    assert_eq!(
        ch.recv().await,
        Some(StreamEvent::Message(net_hublink::InboundMessage {
            data: Bytes::from_static(b"event-after-restart"),
            aux: 1,
        }))
    );

    c_sess.close("test_done");
    offerer.signaling.close("test_done");
    answerer.signaling.close("test_done");
    off_relay.abort();
    ans_relay.abort();
}

#[tokio::test]
async fn fused_bulk_flood_backpressure_keeps_control_responsive_and_nonces_intact() {
    let client_keys = X25519KeyPair::generate();
    let server_keys = X25519KeyPair::generate();

    // Small HWM/LWM to guarantee SCTP backpressure triggers repeatedly during a 2 MiB bulk flood.
    let mut offer_cfg = RtcSessionConfig::new(RtcRole::Offerer);
    offer_cfg.include_loopback = true;
    offer_cfg.high_water_mark = 64 * 1024;
    offer_cfg.low_water_mark = 16 * 1024;

    let mut answer_cfg = RtcSessionConfig::new(RtcRole::Answerer);
    answer_cfg.include_loopback = true;
    answer_cfg.high_water_mark = 64 * 1024;
    answer_cfg.low_water_mark = 16 * 1024;

    let offerer = RtcHublinkSession::start_client(
        offer_cfg,
        ClientSessionOptions::new(test_hello("cli"), client_keys, server_keys.public_key),
    )
    .await
    .unwrap();
    let answerer = RtcHublinkSession::start_server(
        answer_cfg,
        ServerSessionOptions::new(test_hello("hub"), server_keys),
        |_, _| async {
            Ok(DeviceLookupResult::Ok {
                device_id: "dev".into(),
            })
        },
    )
    .await
    .unwrap();

    let (tx1, _rx1) = tokio::sync::mpsc::unbounded_channel();
    let (tx2, _rx2) = tokio::sync::mpsc::unbounded_channel();
    let r1 = spawn_event_relay(offerer.events, answerer.signaling.clone(), tx1);
    let r2 = spawn_event_relay(answerer.events, offerer.signaling.clone(), tx2);

    let offer = offerer.signaling.create_offer(false).await.unwrap();
    answerer
        .signaling
        .set_remote_description(offer)
        .await
        .unwrap();
    let answer = answerer.signaling.create_answer().await.unwrap();
    offerer
        .signaling
        .set_remote_description(answer)
        .await
        .unwrap();

    let (c_sess, mut s_sess) = tokio::time::timeout(Duration::from_secs(15), async {
        let (cr, sr) = tokio::join!(offerer.session_rx, answerer.session_rx);
        (cr.unwrap().unwrap(), sr.unwrap().unwrap())
    })
    .await
    .unwrap();

    // Transfer 2 MiB across bulk lane (32 x 64 KiB messages) while sending control PINGs concurrently!
    let total_chunks = 32usize;
    let chunk_size = 64 * 1024usize;
    let bulk_stream = c_sess
        .open_stream(OpenStreamOptions {
            kind: StreamKind::Forward,
            ..Default::default()
        })
        .unwrap();

    let server_reader = tokio::spawn(async move {
        let mut st = s_sess.incoming_streams.recv().await.unwrap();
        let mut received = 0usize;
        while let Some(ev) = st.recv().await {
            match ev {
                StreamEvent::Message(msg) => {
                    assert_eq!(msg.data.len(), chunk_size);
                    assert_eq!(msg.aux, received as u32);
                    let expected = seq_bytes(chunk_size);
                    assert_eq!(msg.data, expected);
                    received += 1;
                }
                StreamEvent::End => break,
                StreamEvent::Cancelled { code, reason } => {
                    panic!("bulk stream cancelled: {code:?} {reason}")
                }
            }
        }
        assert_eq!(received, total_chunks);
    });

    let sender = tokio::spawn(async move {
        let data = seq_bytes(chunk_size);
        for i in 0..total_chunks {
            bulk_stream
                .send(
                    data.clone(),
                    StreamSendOptions {
                        fin: i + 1 == total_chunks,
                        aux: i as u32,
                    },
                )
                .await
                .unwrap();
        }
    });

    // Concurrently send control-lane pings while bulk is flooding under 64 KiB HWM!
    for i in 0..5u8 {
        let rtt = c_sess
            .ping(&[i], Duration::from_secs(5))
            .await
            .expect("control ping must succeed during bulk flood");
        assert!(rtt < Duration::from_secs(5));
    }

    tokio::time::timeout(Duration::from_secs(20), async {
        sender.await.unwrap();
        server_reader.await.unwrap();
    })
    .await
    .expect("bulk flood transfer timed out");

    c_sess.close("done");
    offerer.signaling.close("done");
    answerer.signaling.close("done");
    r1.abort();
    r2.abort();
}

#[tokio::test]
async fn failed_grace_timeout_and_recovery_within_grace() {
    // 1. Staying failed past failed_grace closes with "peer_connection_failed".
    {
        let mut cfg = RtcSessionConfig::new(RtcRole::Answerer);
        cfg.include_loopback = true;
        cfg.failed_grace = Duration::from_millis(40);
        let mut peer = RtcPeer::spawn(cfg).await.unwrap();

        peer.control().simulate_connection_state("disconnected");
        peer.control().simulate_connection_state("failed");
        // Duplicate failed state must not reset/duplicate the timer.
        peer.control().simulate_connection_state("failed");

        let reason = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = peer.next_event().await {
                if let RtcEvent::Closed { reason } = ev {
                    return reason;
                }
            }
            panic!("event stream ended without Closed");
        })
        .await
        .expect("failed grace did not fire");
        assert_eq!(reason, "peer_connection_failed");
    }

    // 2. Recovering to connected within grace keeps session open; failing again closes after grace.
    {
        let mut cfg = RtcSessionConfig::new(RtcRole::Answerer);
        cfg.include_loopback = true;
        cfg.failed_grace = Duration::from_millis(60);
        let mut peer = RtcPeer::spawn(cfg).await.unwrap();

        peer.control().simulate_connection_state("failed");
        tokio::time::sleep(Duration::from_millis(15)).await;
        peer.control().simulate_connection_state("connected");

        // Must NOT close during 150ms (> 2x failed_grace).
        let early_close = tokio::time::timeout(Duration::from_millis(150), async {
            while let Some(ev) = peer.next_event().await {
                if let RtcEvent::Closed { reason } = ev {
                    return Some(reason);
                }
            }
            None
        })
        .await;
        assert!(early_close.is_err(), "recovered peer must not close");

        // Fail again -> grace re-arms and closes cleanly.
        peer.control().simulate_connection_state("failed");
        let reason = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(ev) = peer.next_event().await {
                if let RtcEvent::Closed { reason } = ev {
                    return reason;
                }
            }
            panic!("event stream ended without Closed");
        })
        .await
        .expect("second failed grace did not fire");
        assert_eq!(reason, "peer_connection_failed");
    }
}

#[tokio::test]
async fn wrong_channel_rejection_and_closing_single_lane_closes_session() {
    let mut offer_cfg = RtcSessionConfig::new(RtcRole::Offerer);
    offer_cfg.include_loopback = true;
    let mut answer_cfg = RtcSessionConfig::new(RtcRole::Answerer);
    answer_cfg.include_loopback = true;

    let offerer = RtcPeer::spawn(offer_cfg).await.unwrap();
    let answerer = RtcPeer::spawn(answer_cfg).await.unwrap();

    let (off_ctrl, off_ev, _off_data) = offerer.split();
    let (ans_ctrl, ans_ev, mut ans_data) = answerer.split();

    let (off_log_tx, mut off_log_rx) = tokio::sync::mpsc::unbounded_channel();
    let (ans_log_tx, mut ans_log_rx) = tokio::sync::mpsc::unbounded_channel();
    let r1 = spawn_peer_event_relay(off_ev, ans_ctrl.clone(), off_log_tx);
    let r2 = spawn_peer_event_relay(ans_ev, off_ctrl.clone(), ans_log_tx);

    let offer = off_ctrl.create_offer(false).await.unwrap();
    ans_ctrl.set_remote_description(offer).await.unwrap();
    let answer = ans_ctrl.create_answer().await.unwrap();
    off_ctrl.set_remote_description(answer).await.unwrap();

    // Wait for both sides to emit Open.
    async fn wait_open(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<RtcEvent>,
    ) -> (u32, Vec<String>) {
        tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(ev) = rx.recv().await {
                if let RtcEvent::Open { max_message, lanes } = ev {
                    return (max_message, lanes);
                }
            }
            panic!("closed before open");
        })
        .await
        .unwrap()
    }
    let (max_a, lanes_a) = wait_open(&mut off_log_rx).await;
    let (max_b, lanes_b) = wait_open(&mut ans_log_rx).await;
    assert_eq!(max_a, DEFAULT_MAX_MESSAGE_CAP);
    assert_eq!(max_b, DEFAULT_MAX_MESSAGE_CAP);
    assert_eq!(lanes_a, vec!["control", "events", "bulk"]);
    assert_eq!(lanes_b, vec!["control", "events", "bulk"]);

    // 1. Offerer opens an unknown channel "rogue" and an unordered partial-reliability "control" duplicate.
    off_ctrl.open_custom_channel(ChannelConfig {
        label: "rogue".into(),
        ordered: true,
        reliability: Reliability::Reliable,
        negotiated: None,
        protocol: String::new(),
    });
    off_ctrl.open_custom_channel(ChannelConfig {
        label: "control".into(),
        ordered: false,
        reliability: Reliability::MaxRetransmits { retransmits: 0 },
        negotiated: None,
        protocol: String::new(),
    });

    // Answerer emits invalid_channel_config error for the unordered channel without closing valid session!
    let saw_invalid_err = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = ans_log_rx.recv().await {
            if let RtcEvent::Error { ref code, .. } = ev {
                if code == "invalid_channel_config" {
                    return true;
                }
            }
            if let RtcEvent::Closed { reason } = ev {
                panic!("valid session should not close on rejected extra channel: {reason}");
            }
        }
        false
    })
    .await
    .unwrap();
    assert!(saw_invalid_err);

    // Valid lanes still carry traffic normally!
    off_ctrl
        .send(LaneClass::Control, Bytes::from_static(b"still-healthy"))
        .await
        .unwrap();
    let pkt = tokio::time::timeout(Duration::from_secs(5), ans_data.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pkt.lane, LaneClass::Control);
    assert_eq!(pkt.payload, Bytes::from_static(b"still-healthy"));

    // 2. Closing ANY single valid hublink lane closes the session with "datachannel_closed:events"!
    off_ctrl.close_lane_channel(LaneClass::Events);
    let off_closed = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = off_log_rx.recv().await {
            if let RtcEvent::Closed { reason } = ev {
                return reason;
            }
        }
        panic!("offerer did not emit Closed");
    })
    .await
    .unwrap();
    assert_eq!(off_closed, "datachannel_closed:events");

    let ans_closed = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = ans_log_rx.recv().await {
            if let RtcEvent::Closed { reason } = ev {
                return reason;
            }
        }
        panic!("answerer did not emit Closed");
    })
    .await
    .unwrap();
    assert!(
        ans_closed == "datachannel_closed:events" || ans_closed == "peer_connection_closed",
        "unexpected answerer close reason: {ans_closed}"
    );

    off_ctrl.close("done");
    ans_ctrl.close("done");
    r1.abort();
    r2.abort();
}

#[test]
fn remote_peer_closing_single_datachannel_closes_core_with_datachannel_closed() {
    use net_rtc::{pure_rust_crypto_provider, CoreAction};
    use str0m::change::SdpOffer;
    use str0m::net::{Protocol, Receive};
    use str0m::{Candidate, Event, Input, Output, Rtc};

    let now = Instant::now();
    let addr_l: SocketAddr = "127.0.0.1:41001".parse().unwrap();
    let addr_r: SocketAddr = "127.0.0.1:41002".parse().unwrap();

    // Raw str0m offerer (simulates a browser closing one DataChannel without closing DTLS).
    let mut raw_offerer = Rtc::builder()
        .set_crypto_provider(pure_rust_crypto_provider())
        .build(now);
    raw_offerer.add_local_candidate(Candidate::host(addr_l, Protocol::Udp).unwrap());

    let mut api = raw_offerer.sdp_api();
    let _c_ctrl = api.add_channel("control".into());
    let c_events = api.add_channel("events".into());
    let _c_bulk = api.add_channel("bulk".into());
    let (offer, pending) = api.apply().unwrap();

    // Our RtcCore answerer under test.
    let mut cfg = RtcSessionConfig::new(RtcRole::Answerer);
    cfg.include_loopback = true;
    let mut answerer = RtcCore::new(&cfg, now);
    answerer.add_local_candidate(Candidate::host(addr_r, Protocol::Udp).unwrap());
    answerer
        .set_remote_description(RtcSessionDescription {
            sdp_type: SdpType::Offer,
            sdp: offer.to_sdp_string(),
            ice_restart: false,
        })
        .unwrap();
    let ans = answerer.create_answer().unwrap();
    raw_offerer
        .sdp_api()
        .accept_answer(
            pending,
            str0m::change::SdpAnswer::from_sdp_string(&ans.sdp).unwrap(),
        )
        .unwrap();
    let _ = SdpOffer::from_sdp_string(&offer.to_sdp_string()).unwrap();

    // Step both sides in-memory until answerer reaches Open.
    let mut t = now;
    let mut opened = false;
    let mut closed_reason: Option<String> = None;
    let mut closed_events_channel = false;

    for _ in 0..400 {
        // Poll raw_offerer -> feed answerer
        let t_l = loop {
            match raw_offerer.poll_output().unwrap() {
                Output::Transmit(tr) => {
                    let recv = Receive::new(Protocol::Udp, addr_l, addr_r, &tr.contents).unwrap();
                    answerer.handle_receive(t, recv);
                }
                Output::Event(Event::ChannelOpen(_, _)) => {}
                Output::Event(_) => {}
                Output::Timeout(next) => break next,
            }
        };

        // Poll answerer -> feed raw_offerer
        let t_r = loop {
            match answerer.poll_action(t) {
                CoreAction::Transmit(tr) => {
                    let recv = Receive::new(Protocol::Udp, addr_r, addr_l, &tr.contents).unwrap();
                    let _ = raw_offerer.handle_input(Input::Receive(t, recv));
                }
                CoreAction::Event(RtcEvent::Open { .. }) => {
                    opened = true;
                }
                CoreAction::Event(RtcEvent::Closed { reason }) => {
                    closed_reason = Some(reason);
                    break t + Duration::from_secs(1);
                }
                CoreAction::Event(_) | CoreAction::Data { .. } | CoreAction::LaneWritable(_) => {}
                CoreAction::Timeout(next) => break next,
            }
        };

        if closed_reason.is_some() {
            break;
        }
        if opened && !closed_events_channel {
            closed_events_channel = true;
            // Remote peer closes ONLY the "events" DataChannel, leaving DTLS alive!
            raw_offerer.direct_api().close_data_channel(c_events);
        }

        let next = t_l.min(t_r).min(t + Duration::from_millis(50));
        t = next.max(t + Duration::from_millis(1));
        let _ = raw_offerer.handle_input(Input::Timeout(t));
        answerer.handle_timeout(t);
    }

    assert!(opened, "answerer must open first");
    assert_eq!(closed_reason.as_deref(), Some("datachannel_closed:events"));
}

#[tokio::test]
async fn sctp_max_message_negotiation_zero_clamp_and_too_small_rejection() {
    // 1. Custom 128 KiB negotiates cleanly; > 128 KiB rejected locally.
    {
        let mut offer_cfg = RtcSessionConfig::new(RtcRole::Offerer);
        offer_cfg.include_loopback = true;
        offer_cfg.max_message_size = Some(131_072);
        let mut answer_cfg = RtcSessionConfig::new(RtcRole::Answerer);
        answer_cfg.include_loopback = true;
        answer_cfg.max_message_size = Some(131_072);

        let offerer = RtcPeer::spawn(offer_cfg).await.unwrap();
        let answerer = RtcPeer::spawn(answer_cfg).await.unwrap();
        let (off_ctrl, off_ev, _off_d) = offerer.split();
        let (ans_ctrl, ans_ev, mut ans_d) = answerer.split();
        let (t1, mut r1_ev) = tokio::sync::mpsc::unbounded_channel();
        let (t2, mut r2_ev) = tokio::sync::mpsc::unbounded_channel();
        let h1 = spawn_peer_event_relay(off_ev, ans_ctrl.clone(), t1);
        let h2 = spawn_peer_event_relay(ans_ev, off_ctrl.clone(), t2);

        let offer = off_ctrl.create_offer(false).await.unwrap();
        ans_ctrl.set_remote_description(offer).await.unwrap();
        let answer = ans_ctrl.create_answer().await.unwrap();
        off_ctrl.set_remote_description(answer).await.unwrap();

        async fn open_max(rx: &mut tokio::sync::mpsc::UnboundedReceiver<RtcEvent>) -> u32 {
            tokio::time::timeout(Duration::from_secs(15), async {
                while let Some(ev) = rx.recv().await {
                    if let RtcEvent::Open { max_message, .. } = ev {
                        return max_message;
                    }
                }
                panic!("no Open event");
            })
            .await
            .unwrap()
        }
        assert_eq!(open_max(&mut r1_ev).await, 131_072);
        assert_eq!(open_max(&mut r2_ev).await, 131_072);

        // Full 64 KiB frame succeeds cleanly.
        let p64 = seq_bytes(65_536);
        off_ctrl.send(LaneClass::Bulk, p64.clone()).await.unwrap();
        let got = tokio::time::timeout(Duration::from_secs(5), ans_d.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got.payload, p64);

        // Exceeding 131072 fails locally without closing session.
        let oversize = Bytes::from(vec![0u8; 131_073]);
        assert!(off_ctrl.send(LaneClass::Bulk, oversize).await.is_err());

        off_ctrl.close("done");
        ans_ctrl.close("done");
        h1.abort();
        h2.abort();
    }

    // 2. Remote a=max-message-size:0 clamps to 262144; < 65536 fails with max_message_too_small.
    {
        let mut offer_cfg = RtcSessionConfig::new(RtcRole::Offerer);
        offer_cfg.include_loopback = true;
        let mut answer_cfg = RtcSessionConfig::new(RtcRole::Answerer);
        answer_cfg.include_loopback = true;

        let offerer = RtcPeer::spawn(offer_cfg).await.unwrap();
        let answerer = RtcPeer::spawn(answer_cfg).await.unwrap();
        let (off_ctrl, off_ev, _) = offerer.split();
        let (ans_ctrl, ans_ev, _) = answerer.split();
        let (t1, mut r1_ev) = tokio::sync::mpsc::unbounded_channel();
        let (t2, mut r2_ev) = tokio::sync::mpsc::unbounded_channel();
        let h1 = spawn_peer_event_relay(off_ev, ans_ctrl.clone(), t1);
        let h2 = spawn_peer_event_relay(ans_ev, off_ctrl.clone(), t2);

        let mut offer = off_ctrl.create_offer(false).await.unwrap();
        // Rewrite offer a=max-message-size to 0 (unlimited per RFC 8841).
        offer.sdp = offer
            .sdp
            .replace("a=max-message-size:262144", "a=max-message-size:0");
        ans_ctrl.set_remote_description(offer).await.unwrap();
        let mut answer = ans_ctrl.create_answer().await.unwrap();
        // Rewrite answer a=max-message-size to 32768 (< 65536 minimum) so offerer rejects!
        answer.sdp = answer
            .sdp
            .replace("a=max-message-size:262144", "a=max-message-size:32768");
        off_ctrl.set_remote_description(answer).await.unwrap();

        // Answerer saw 0 -> clamps to 262144 and opens!
        let ans_max = tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(ev) = r2_ev.recv().await {
                if let RtcEvent::Open { max_message, .. } = ev {
                    return max_message;
                }
            }
            panic!("answerer did not open");
        })
        .await
        .unwrap();
        assert_eq!(ans_max, DEFAULT_MAX_MESSAGE_CAP);
        assert!(ans_max >= MIN_MAX_MESSAGE);

        // Offerer saw 32768 (< 65536) -> emits max_message_too_small and closes!
        let off_closed = tokio::time::timeout(Duration::from_secs(15), async {
            while let Some(ev) = r1_ev.recv().await {
                if let RtcEvent::Closed { reason } = ev {
                    return reason;
                }
            }
            panic!("offerer did not close");
        })
        .await
        .unwrap();
        assert_eq!(off_closed, "max_message_too_small");

        off_ctrl.close("done");
        ans_ctrl.close("done");
        h1.abort();
        h2.abort();
    }
}

#[test]
fn an_answerer_sends_checks_before_it_receives_a_packet() {
    let now = Instant::now();
    let local: SocketAddr = "192.0.2.1:4000".parse().unwrap();
    let mut offerer = RtcCore::new(&RtcSessionConfig::new(RtcRole::Offerer), now);
    let offer = offerer.create_offer(false).unwrap();
    let mut answerer = RtcCore::new(&RtcSessionConfig::new(RtcRole::Answerer), now);
    answerer.add_local_candidate(Candidate::host(local, Protocol::Udp).unwrap());
    answerer.set_remote_description(offer).unwrap();
    answerer.create_answer().unwrap();
    answerer
        .add_ice_candidate(RtcIceCandidate {
            candidate: "candidate:1 1 udp 1 198.51.100.7 5000 typ relay".into(),
            sdp_mid: None,
            sdp_mline_index: None,
            username_fragment: None,
        })
        .unwrap();

    let end = Instant::now() + Duration::from_secs(5);
    let checked = loop {
        match answerer.poll_action(end) {
            CoreAction::Transmit(t) => break Some(t.destination),
            CoreAction::Timeout(at) if at > end => break None,
            CoreAction::Timeout(at) => answerer.handle_timeout(at),
            _ => {}
        }
    };
    assert_eq!(checked, Some("198.51.100.7:5000".parse().unwrap()));
}

#[test]
fn remote_ice_candidate_queue_caps_at_128_before_remote_sdp() {
    let cfg = RtcSessionConfig::new(RtcRole::Answerer);
    let mut core = RtcCore::new(&cfg, Instant::now());

    for i in 0..128u16 {
        core.add_ice_candidate(RtcIceCandidate {
            candidate: format!(
                "candidate:{} 1 udp 2113929471 127.0.0.1 {} typ host",
                i + 1,
                20_000 + i
            ),
            sdp_mid: Some("0".into()),
            sdp_mline_index: Some(0),
            username_fragment: None,
        })
        .expect("should queue up to 128 candidates");
    }

    // 129th must be rejected with queue full!
    let err = core
        .add_ice_candidate(RtcIceCandidate {
            candidate: "candidate:129 1 udp 2113929471 127.0.0.1 20129 typ host".into(),
            sdp_mid: Some("0".into()),
            sdp_mline_index: Some(0),
            username_fragment: None,
        })
        .unwrap_err();
    assert_eq!(err.code(), "ice_candidate_failed");

    // Empty end-of-candidates string is accepted cleanly even when queue is full.
    core.add_ice_candidate(RtcIceCandidate {
        candidate: String::new(),
        sdp_mid: None,
        sdp_mline_index: None,
        username_fragment: None,
    })
    .unwrap();
}

#[tokio::test]
async fn stun_uri_parsing_and_localhost_stun_srflx_gathering() {
    let parsed = parse_ice_servers(&[
        RtcIceServer {
            urls: vec!["stun:127.0.0.1:3478".into()],
            username: None,
            credential: None,
        },
        RtcIceServer {
            urls: vec![
                "turn:turn.example.com:3478?transport=udp".into(),
                "turn:turn.example.com:3478?transport=tcp".into(),
                "turns:turn.example.com:5349".into(),
            ],
            username: Some("u".into()),
            credential: Some("p".into()),
        },
    ]);
    assert_eq!(parsed.endpoints.len(), 3);
    assert_eq!(parsed.unusable, ["turns:turn.example.com:5349"]);

    // Start a tiny localhost mock STUN server responding to Binding Requests with XOR-MAPPED-ADDRESS.
    let stun_sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let stun_addr: SocketAddr = stun_sock.local_addr().unwrap();
    let stun_task = tokio::spawn(async move {
        let mut buf = [0u8; 512];
        if let Ok((n, from)) = stun_sock.recv_from(&mut buf).await {
            if n >= 20 && buf[0] == 0x00 && buf[1] == 0x01 {
                let mut resp = Vec::with_capacity(32);
                resp.extend_from_slice(&0x0101u16.to_be_bytes()); // Binding Success
                resp.extend_from_slice(&12u16.to_be_bytes()); // 1 attr (4 + 8)
                resp.extend_from_slice(&buf[4..20]); // cookie + tid
                resp.extend_from_slice(&0x0020u16.to_be_bytes()); // XOR-MAPPED-ADDRESS
                resp.extend_from_slice(&8u16.to_be_bytes());
                resp.push(0);
                resp.push(1); // IPv4
                let xport = from.port() ^ 0x2112;
                resp.extend_from_slice(&xport.to_be_bytes());
                // Report a distinct NAT-mapped public IP (RFC 5737 TEST-NET-3)
                // so ICE adds it as a distinct srflx candidate alongside localhost host.
                let mapped_ip = std::net::Ipv4Addr::new(203, 0, 113, 42);
                let xip = u32::from(mapped_ip) ^ 0x2112_A442;
                resp.extend_from_slice(&xip.to_be_bytes());
                let _ = stun_sock.send_to(&resp, from).await;
            }
        }
    });

    let mut cfg = RtcSessionConfig::new(RtcRole::Offerer);
    cfg.include_loopback = true;
    cfg.ice_servers = vec![RtcIceServer {
        urls: vec![format!("stun:{}", stun_addr)],
        username: None,
        credential: None,
    }];
    let mut peer = RtcPeer::spawn(cfg).await.unwrap();

    let saw_srflx = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(ev) = peer.next_event().await {
            if let RtcEvent::IceCandidate { candidate, .. } = ev {
                if candidate.contains("typ srflx") {
                    return true;
                }
            }
        }
        false
    })
    .await
    .expect("timed out waiting for srflx candidate from local STUN");
    assert!(saw_srflx);
    peer.close("done");
    stun_task.await.unwrap();
}

#[tokio::test]
async fn fused_signaling_drop_after_established_and_close_during_pending_lookup() {
    let client_kp = X25519KeyPair::generate();
    let server_kp = X25519KeyPair::generate();

    // 1. Dropping signaling handle after Established must NOT busy-spin or freeze the session.
    let mut c_cfg = RtcSessionConfig::new(RtcRole::Offerer);
    c_cfg.include_loopback = true;
    let mut s_cfg = RtcSessionConfig::new(RtcRole::Answerer);
    s_cfg.include_loopback = true;

    let mut c_opts = ClientSessionOptions::new(
        test_hello("client"),
        client_kp.clone(),
        server_kp.public_key,
    );
    c_opts.handshake_timeout = Duration::from_secs(10);
    let mut s_opts = ServerSessionOptions::new(test_hello("server"), server_kp.clone());
    s_opts.handshake_timeout = Duration::from_secs(10);

    let client = RtcHublinkSession::start_client(c_cfg, c_opts)
        .await
        .unwrap();
    let server = RtcHublinkSession::start_server(s_cfg, s_opts, |_pk, _h| async {
        Ok(DeviceLookupResult::Ok {
            device_id: "dev-1".into(),
        })
    })
    .await
    .unwrap();

    let (c_sig, mut c_events, c_rx) = (client.signaling, client.events, client.session_rx);
    let (s_sig, mut s_events, s_rx) = (server.signaling, server.events, server.session_rx);

    let c_sig_ice = c_sig.clone();
    let s_sig_ice = s_sig.clone();
    let c_ev_task = tokio::spawn(async move {
        while let Some(ev) = c_events.recv().await {
            if let RtcEvent::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
                username_fragment,
            } = ev
            {
                let _ = s_sig_ice
                    .add_ice_candidate(RtcIceCandidate {
                        candidate,
                        sdp_mid,
                        sdp_mline_index,
                        username_fragment,
                    })
                    .await;
            }
        }
    });
    let s_ev_task = tokio::spawn(async move {
        while let Some(ev) = s_events.recv().await {
            if let RtcEvent::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
                username_fragment,
            } = ev
            {
                let _ = c_sig_ice
                    .add_ice_candidate(RtcIceCandidate {
                        candidate,
                        sdp_mid,
                        sdp_mline_index,
                        username_fragment,
                    })
                    .await;
            }
        }
    });

    let offer = c_sig.create_offer(false).await.unwrap();
    s_sig.set_remote_description(offer).await.unwrap();
    let answer = s_sig.create_answer().await.unwrap();
    c_sig.set_remote_description(answer).await.unwrap();

    let (c_sess, s_sess) =
        tokio::try_join!(async { c_rx.await.unwrap() }, async { s_rx.await.unwrap() },).unwrap();

    // Drop ALL signaling handles + event tasks so cmd_rx closes while Established!
    drop(c_sig);
    drop(s_sig);
    c_ev_task.abort();
    s_ev_task.abort();

    // Ping & data must continue working promptly with zero freeze.
    let rtt = tokio::time::timeout(
        Duration::from_secs(5),
        c_sess.ping(b"alive", Duration::from_secs(3)),
    )
    .await
    .expect("session frozen after signaling drop")
    .unwrap();
    assert!(rtt < Duration::from_secs(3));
    c_sess.close("done");
    s_sess.close("done");

    // 2. Closing a server fused session while async device lookup is parked completes immediately.
    let mut c2_cfg = RtcSessionConfig::new(RtcRole::Offerer);
    c2_cfg.include_loopback = true;
    let mut s2_cfg = RtcSessionConfig::new(RtcRole::Answerer);
    s2_cfg.include_loopback = true;

    let mut c2_opts =
        ClientSessionOptions::new(test_hello("client"), client_kp, server_kp.public_key);
    c2_opts.handshake_timeout = Duration::from_secs(10);
    let mut s2_opts = ServerSessionOptions::new(test_hello("server"), server_kp);
    s2_opts.handshake_timeout = Duration::from_secs(10);

    let (lookup_started_tx, lookup_started_rx) = tokio::sync::oneshot::channel::<()>();
    let client2 = RtcHublinkSession::start_client(c2_cfg, c2_opts)
        .await
        .unwrap();
    let server2 = RtcHublinkSession::start_server(s2_cfg, s2_opts, move |_pk, _h| async move {
        let _ = lookup_started_tx.send(());
        std::future::pending::<Result<DeviceLookupResult, String>>().await
    })
    .await
    .unwrap();

    let c2_sig_ice = client2.signaling.clone();
    let s2_sig_ice = server2.signaling.clone();
    let mut c2_events = client2.events;
    let mut s2_events = server2.events;
    let t1 = tokio::spawn(async move {
        while let Some(ev) = c2_events.recv().await {
            if let RtcEvent::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
                username_fragment,
            } = ev
            {
                let _ = s2_sig_ice
                    .add_ice_candidate(RtcIceCandidate {
                        candidate,
                        sdp_mid,
                        sdp_mline_index,
                        username_fragment,
                    })
                    .await;
            }
        }
    });
    let t2 = tokio::spawn(async move {
        while let Some(ev) = s2_events.recv().await {
            if let RtcEvent::IceCandidate {
                candidate,
                sdp_mid,
                sdp_mline_index,
                username_fragment,
            } = ev
            {
                let _ = c2_sig_ice
                    .add_ice_candidate(RtcIceCandidate {
                        candidate,
                        sdp_mid,
                        sdp_mline_index,
                        username_fragment,
                    })
                    .await;
            }
        }
    });

    let offer2 = client2.signaling.create_offer(false).await.unwrap();
    server2
        .signaling
        .set_remote_description(offer2)
        .await
        .unwrap();
    let answer2 = server2.signaling.create_answer().await.unwrap();
    client2
        .signaling
        .set_remote_description(answer2)
        .await
        .unwrap();

    // Wait until server enters ServerAwaitingLookup, then close server immediately!
    tokio::time::timeout(Duration::from_secs(10), lookup_started_rx)
        .await
        .expect("server never entered lookup")
        .unwrap();
    server2.signaling.close("shutdown_during_lookup");
    let srv_res = tokio::time::timeout(Duration::from_secs(3), server2.session_rx)
        .await
        .expect("server hung ignoring close() during pending lookup")
        .unwrap();
    assert!(srv_res.is_err());
    client2.signaling.close("done");
    t1.abort();
    t2.abort();
}

#[test]
fn sdp_description_serde_roundtrip() {
    let desc = RtcSessionDescription {
        sdp_type: SdpType::Offer,
        sdp: "v=0\r\n".into(),
        ice_restart: true,
    };
    let json = serde_json::to_string(&desc).unwrap();
    assert!(json.contains(r#""type":"offer""#));
    assert!(json.contains(r#""iceRestart":true"#));
    let back: RtcSessionDescription = serde_json::from_str(&json).unwrap();
    assert_eq!(back, desc);
}
