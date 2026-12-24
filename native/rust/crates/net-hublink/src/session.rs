//! L2 hublink sessions: Noise IK handshake + Hello negotiation + 6-way per-lane
//! AEAD encryption + L1 Multiplexer, plus L1-only session mode for local stdio.

use std::future::Future;
use std::time::Duration;

use bytes::Bytes;
use tokio::sync::mpsc;

use crate::crypto::{X25519KeyPair, DH_LEN, HASH_LEN};
use crate::error::{HandshakeError, HublinkError, PeerMetadata};
use crate::frame::{ENCRYPTED_OVERHEAD, MAX_WIRE_FRAME};
use crate::hello::{
    decode_hello, decode_hello_reply, encode_hello, encode_hello_reply, negotiate_hello,
    HandshakeErrorCode, Hello, HelloAccept, HelloReject, HelloReply, NegotiationOutcome,
    PeerRanges, SessionMode, HUBLINK_PROLOGUE,
};
use crate::mux::{spawn_l0_mux_driver, Multiplexer, MuxEngine, MuxOptions};
use crate::noise::{NoiseIKInitiator, NoiseIKResponder, Role};
use crate::stream::{MuxStream, OpenStreamOptions};
use crate::transport::{
    BoundedLaneQueue, L0Event, L0Transport, LaneClass, SendOutcome, TransportKind,
    DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES,
};
use crate::verify::derive_session_verify_key;

/// Default Noise IK handshake timeout (15 seconds).
pub const DEFAULT_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

/// Default grace period before closing L0 after sending an encrypted HelloReject (1 second).
pub const DEFAULT_REJECT_CLOSE_DELAY: Duration = Duration::from_secs(1);

/// Result of server-side device authorization lookup after authenticating the
/// client's static X25519 public key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeviceLookupResult {
    /// Known paired device; enters normal session mode.
    Ok { device_id: String },
    /// Unknown device; enters pairing mode only if `allow_pairing == true`.
    Unknown { allow_pairing: bool },
    /// Explicitly revoked device; server sends encrypted `device_revoked`.
    Revoked,
    /// Capacity or policy drop; server closes immediately with no reply.
    Drop { reason: String },
}

/// Client (initiator) L2 Noise IK session options.
#[derive(Debug, Clone)]
pub struct ClientSessionOptions {
    pub hello: Hello,
    pub static_key_pair: X25519KeyPair,
    pub server_static_pub_key: [u8; DH_LEN],
    /// Deterministic ephemeral key override for test vectors only.
    pub ephemeral_key_pair: Option<X25519KeyPair>,
    pub handshake_timeout: Duration,
    pub mux: Option<MuxOptions>,
}

impl ClientSessionOptions {
    pub fn new(
        hello: Hello,
        static_key_pair: X25519KeyPair,
        server_static_pub_key: [u8; DH_LEN],
    ) -> Self {
        Self {
            hello,
            static_key_pair,
            server_static_pub_key,
            ephemeral_key_pair: None,
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            mux: None,
        }
    }
}

/// Server (responder) L2 Noise IK session options.
#[derive(Debug, Clone)]
pub struct ServerSessionOptions {
    pub hello: Hello,
    pub static_key_pair: X25519KeyPair,
    /// Deterministic ephemeral key override for test vectors only.
    pub ephemeral_key_pair: Option<X25519KeyPair>,
    pub handshake_timeout: Duration,
    pub reject_close_delay: Duration,
    pub mux: Option<MuxOptions>,
}

impl ServerSessionOptions {
    pub fn new(hello: Hello, static_key_pair: X25519KeyPair) -> Self {
        Self {
            hello,
            static_key_pair,
            ephemeral_key_pair: None,
            handshake_timeout: DEFAULT_HANDSHAKE_TIMEOUT,
            reject_close_delay: DEFAULT_REJECT_CLOSE_DELAY,
            mux: None,
        }
    }
}

/// Established hublink session (either Noise IK encrypted L2 or L1-only for stdio).
pub struct HublinkSession {
    pub role: Role,
    pub transport_kind: TransportKind,
    pub encrypted: bool,
    pub mode: SessionMode,
    pub proto: u32,
    pub api: u32,
    pub caps: Vec<String>,
    pub peer_build: String,
    pub peer_static_pub_key: Option<[u8; DH_LEN]>,
    pub device_id: Option<String>,
    pub handshake_hash: Option<[u8; HASH_LEN]>,
    pub verify_key: Option<String>,
    pub mux: Multiplexer,
    pub incoming_streams: mpsc::UnboundedReceiver<MuxStream>,
    pub session_messages: mpsc::UnboundedReceiver<Bytes>,
}

impl HublinkSession {
    pub fn open_stream(&self, opts: OpenStreamOptions) -> Result<MuxStream, HublinkError> {
        self.mux.open_stream(opts)
    }

    pub async fn ping(&self, payload: &[u8], timeout: Duration) -> Result<Duration, HublinkError> {
        self.mux.ping(payload, timeout).await
    }

    pub fn close(&self, reason: &str) {
        self.mux.close(reason);
    }
}

/// Sends a Noise handshake message on `LaneClass::Control`, retrying on
/// `SendOutcome::WouldBlock` once `L0Event::Drain` fires while preserving any
/// racing inbound messages in `pre_queued`.
async fn send_control_handshake_msg(
    l0: &mut L0Transport,
    msg: Bytes,
    pre_queued: &mut [BoundedLaneQueue; 3],
    timeout: Duration,
    label: &str,
) -> Result<(), HandshakeError> {
    let send_fut = async {
        loop {
            match l0.sender.try_send(LaneClass::Control, msg.clone()) {
                SendOutcome::Sent | SendOutcome::Backpressured => return Ok(()),
                SendOutcome::Closed => {
                    return Err(HandshakeError::new(
                        HandshakeErrorCode::HandshakeFailed,
                        format!("transport closed before sending {label}"),
                    )
                    .with_transport_lost(true));
                }
                SendOutcome::WouldBlock => match l0.events.recv().await {
                    Some(L0Event::Drain {
                        lane: LaneClass::Control,
                    }) => continue,
                    Some(L0Event::Drain { .. }) => continue,
                    Some(L0Event::Message { lane, payload }) => {
                        if pre_queued[lane.index()].push(payload).is_err() {
                            l0.sender.close("pre_handler_overflow");
                            return Err(HandshakeError::new(
                                HandshakeErrorCode::HandshakeFailed,
                                "transport closed during handshake: pre_handler_overflow",
                            )
                            .with_transport_lost(true));
                        }
                    }
                    Some(L0Event::Closed { reason }) => {
                        return Err(HandshakeError::new(
                            HandshakeErrorCode::HandshakeFailed,
                            format!("transport closed while sending {label}: {reason}"),
                        )
                        .with_transport_lost(true));
                    }
                    None => {
                        return Err(HandshakeError::new(
                            HandshakeErrorCode::HandshakeFailed,
                            format!("transport closed while sending {label}: eof"),
                        )
                        .with_transport_lost(true));
                    }
                },
            }
        }
    };

    if timeout.is_zero() {
        return send_fut.await;
    }
    tokio::time::timeout(timeout, send_fut).await.map_err(|_| {
        l0.sender.close("handshake timeout");
        HandshakeError::new(
            HandshakeErrorCode::HandshakeFailed,
            format!("handshake timed out while sending {label}"),
        )
        .with_transport_lost(true)
    })?
}

async fn recv_first_control(
    l0: &mut L0Transport,
    timeout: Duration,
) -> Result<(Bytes, [BoundedLaneQueue; 3]), HandshakeError> {
    let pre_queued = [
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
    ];
    recv_first_control_with_queue(l0, pre_queued, timeout).await
}

/// Reads the first control-lane message from `l0` while buffering any racing
/// `events`/`bulk` messages in bounded queues (preserving wire order across
/// handshake completion, matching `firstControl` in `transport.ts`).
async fn recv_first_control_with_queue(
    l0: &mut L0Transport,
    mut pre_queued: [BoundedLaneQueue; 3],
    timeout: Duration,
) -> Result<(Bytes, [BoundedLaneQueue; 3]), HandshakeError> {
    if let Some(early) = pre_queued[LaneClass::Control.index()].pop() {
        return Ok((early, pre_queued));
    }

    let recv_fut = async {
        loop {
            match l0.events.recv().await {
                Some(L0Event::Message {
                    lane: LaneClass::Control,
                    payload,
                }) => return Ok((payload, pre_queued)),
                Some(L0Event::Message { lane, payload }) => {
                    if pre_queued[lane.index()].push(payload).is_err() {
                        l0.sender.close("pre_handler_overflow");
                        return Err(HandshakeError::new(
                            HandshakeErrorCode::HandshakeFailed,
                            "transport closed during handshake: pre_handler_overflow",
                        )
                        .with_transport_lost(true));
                    }
                }
                Some(L0Event::Drain { .. }) => {}
                Some(L0Event::Closed { reason }) => {
                    return Err(HandshakeError::new(
                        HandshakeErrorCode::HandshakeFailed,
                        format!("transport closed during handshake: {reason}"),
                    )
                    .with_transport_lost(true));
                }
                None => {
                    return Err(HandshakeError::new(
                        HandshakeErrorCode::HandshakeFailed,
                        "transport closed during handshake: eof",
                    )
                    .with_transport_lost(true));
                }
            }
        }
    };

    if timeout.is_zero() {
        return recv_fut.await;
    }
    match tokio::time::timeout(timeout, recv_fut).await {
        Ok(res) => res,
        Err(_) => {
            l0.sender.close("handshake timeout");
            Err(HandshakeError::new(
                HandshakeErrorCode::HandshakeFailed,
                format!("handshake timed out after {}ms", timeout.as_millis()),
            )
            .with_transport_lost(true))
        }
    }
}

/// Validates a server's `HelloReply` against the client's `Hello`.
pub fn validate_client_hello_reply(
    reply: HelloReply,
    client_hello: &Hello,
) -> Result<HelloAccept, (&'static str, HandshakeError)> {
    match reply {
        HelloReply::Reject(rej) => {
            let err = HandshakeError::new(
                rej.error,
                format!("handshake rejected: {}", rej.error.as_str()),
            )
            .with_peer(PeerMetadata {
                proto: rej.proto,
                api: rej.api,
                build: rej.build,
            });
            Err((rej.error.as_str(), err))
        }
        HelloReply::Accept(acc) => {
            let peer = PeerMetadata {
                proto: acc.peer.map(|p| p.proto),
                api: acc.peer.map(|p| p.api),
                build: Some(acc.build.clone()),
            };
            if acc.proto < client_hello.proto.min || acc.proto > client_hello.proto.max {
                return Err((
                    "proto_mismatch",
                    HandshakeError::new(
                        HandshakeErrorCode::ProtoMismatch,
                        format!("server selected out-of-range proto {}", acc.proto),
                    )
                    .with_peer(peer),
                ));
            }
            if acc.api < client_hello.api.min || acc.api > client_hello.api.max {
                return Err((
                    "api_mismatch",
                    HandshakeError::new(
                        HandshakeErrorCode::ApiMismatch,
                        format!("server selected out-of-range api {}", acc.api),
                    )
                    .with_peer(peer),
                ));
            }
            Ok(acc)
        }
    }
}

/// Opens a client (initiator) `Noise_IK_25519_ChaChaPoly_BLAKE2s` hublink session
/// over an L0 transport. Refuses `TransportKind::Stdio` (use `open_l1_only_session`).
pub async fn open_client_session(
    mut l0: L0Transport,
    opts: ClientSessionOptions,
) -> Result<HublinkSession, HublinkError> {
    if *l0.sender.kind() == TransportKind::Stdio {
        l0.sender.close("stdio unsupported");
        return Err(HublinkError::Handshake(HandshakeError::new(
            HandshakeErrorCode::HandshakeFailed,
            "hublink L2 session requires a Noise IK transport; stdio uses L1 directly",
        )));
    }

    let client_hello_bytes = encode_hello(&opts.hello)?;
    let mut noise = NoiseIKInitiator::with_ephemeral(
        opts.static_key_pair,
        opts.server_static_pub_key,
        HUBLINK_PROLOGUE,
        opts.ephemeral_key_pair,
    );
    let msg1 = noise.write_message_1(&client_hello_bytes)?;

    let mut pre_queued = [
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
    ];
    send_control_handshake_msg(
        &mut l0,
        Bytes::from(msg1),
        &mut pre_queued,
        opts.handshake_timeout,
        "Noise msg1",
    )
    .await?;

    let (msg2, pre_queued) =
        recv_first_control_with_queue(&mut l0, pre_queued, opts.handshake_timeout).await?;

    let (decrypted_payload, result) = match noise.read_message_2(&msg2) {
        Ok(pair) => pair,
        Err(err) => {
            l0.sender.close("noise handshake failed");
            return Err(HublinkError::Handshake(HandshakeError::new(
                HandshakeErrorCode::HandshakeFailed,
                err.to_string(),
            )));
        }
    };

    let reply = match decode_hello_reply(&decrypted_payload) {
        Ok(r) => r,
        Err(err) => {
            l0.sender.close("bad_hello");
            return Err(HublinkError::Handshake(err));
        }
    };

    let accept = match validate_client_hello_reply(reply, &opts.hello) {
        Ok(acc) => acc,
        Err((close_reason, err)) => {
            l0.sender.close(close_reason);
            return Err(HublinkError::Handshake(err));
        }
    };

    let ciphers = result.derive_per_lane_ciphers(Role::Initiator);
    let handshake_hash = result.handshake_hash;
    let peer_static_pub_key = result.remote_static_pub_key;
    let verify_key = derive_session_verify_key(&handshake_hash);
    drop(result);

    let transport_kind = l0.sender.kind().clone();
    let single_pipe = l0.sender.is_single_pipe();
    let max_frame = l0
        .sender
        .max_message()
        .min(MAX_WIRE_FRAME)
        .saturating_sub(ENCRYPTED_OVERHEAD);

    let mut mux_opts = opts
        .mux
        .unwrap_or_else(|| MuxOptions::new(Role::Initiator, single_pipe));
    mux_opts.role = Role::Initiator;
    mux_opts.single_pipe = single_pipe;
    mux_opts.max_frame_bytes = mux_opts.max_frame_bytes.min(max_frame);

    let (engine, mux, incoming_streams, session_messages) = MuxEngine::new(mux_opts)?;
    spawn_l0_mux_driver(l0, engine, Some(ciphers), Some(pre_queued));

    Ok(HublinkSession {
        role: Role::Initiator,
        transport_kind,
        encrypted: true,
        mode: accept.mode.unwrap_or(SessionMode::Normal),
        proto: accept.proto,
        api: accept.api,
        caps: accept.caps,
        peer_build: accept.build,
        peer_static_pub_key: Some(peer_static_pub_key),
        device_id: None,
        handshake_hash: Some(handshake_hash),
        verify_key: Some(verify_key),
        mux,
        incoming_streams,
        session_messages,
    })
}

fn schedule_reject_close(mut l0: L0Transport, reason: &'static str, delay: Duration) {
    tokio::spawn(async move {
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);
        loop {
            tokio::select! {
                _ = &mut sleep => {
                    l0.sender.close(reason);
                    break;
                }
                ev = l0.events.recv() => {
                    if matches!(ev, None | Some(L0Event::Closed { .. })) {
                        break;
                    }
                }
            }
        }
    });
}

/// Accepts a server (responder) `Noise_IK_25519_ChaChaPoly_BLAKE2s` hublink session
/// over an L0 transport. Refuses `TransportKind::Stdio`.
pub async fn accept_server_session<F, Fut>(
    mut l0: L0Transport,
    opts: ServerSessionOptions,
    lookup_device: F,
) -> Result<HublinkSession, HublinkError>
where
    F: FnOnce([u8; DH_LEN], Hello) -> Fut,
    Fut: Future<Output = Result<DeviceLookupResult, String>>,
{
    if *l0.sender.kind() == TransportKind::Stdio {
        l0.sender.close("stdio unsupported");
        return Err(HublinkError::Handshake(HandshakeError::new(
            HandshakeErrorCode::HandshakeFailed,
            "hublink L2 session requires a Noise IK transport; stdio uses L1 directly",
        )));
    }

    let mut noise = NoiseIKResponder::with_ephemeral(
        opts.static_key_pair,
        HUBLINK_PROLOGUE,
        opts.ephemeral_key_pair,
    );

    let (msg1, pre_queued) = recv_first_control(&mut l0, opts.handshake_timeout).await?;

    let (client_payload, remote_static_pub_key) = match noise.read_message_1(&msg1) {
        Ok(pair) => pair,
        Err(err) => {
            l0.sender.close("noise handshake failed");
            return Err(HublinkError::Handshake(HandshakeError::new(
                HandshakeErrorCode::HandshakeFailed,
                err.to_string(),
            )));
        }
    };

    let reject_with = |noise: NoiseIKResponder,
                       l0: L0Transport,
                       rej: HelloReject,
                       detail: String,
                       peer: PeerMetadata|
     -> HublinkError {
        let code = rej.error;
        if let Ok(payload) = encode_hello_reply(&HelloReply::Reject(rej)) {
            if let Ok((msg2, _result)) = noise.write_message_2(&payload) {
                let _ = l0.sender.try_send(LaneClass::Control, Bytes::from(msg2));
            }
        }
        schedule_reject_close(l0, code.as_str(), opts.reject_close_delay);
        HublinkError::Handshake(HandshakeError::new(code, detail).with_peer(peer))
    };

    let client_hello = match decode_hello(&client_payload) {
        Ok(h) => h,
        Err(_) => {
            return Err(reject_with(
                noise,
                l0,
                HelloReject {
                    error: HandshakeErrorCode::BadHello,
                    proto: None,
                    api: None,
                    build: Some(opts.hello.build.clone()),
                },
                "client hello invalid".into(),
                PeerMetadata::default(),
            ));
        }
    };

    let client_peer = PeerMetadata {
        proto: Some(client_hello.proto),
        api: Some(client_hello.api),
        build: Some(client_hello.build.clone()),
    };

    let lookup = match lookup_device(remote_static_pub_key, client_hello.clone()).await {
        Ok(res) => res,
        Err(err_msg) => {
            l0.sender.close("device lookup failed");
            return Err(HublinkError::Handshake(
                HandshakeError::new(HandshakeErrorCode::HandshakeFailed, err_msg)
                    .with_peer(client_peer),
            ));
        }
    };

    let (mode, device_id) = match lookup {
        DeviceLookupResult::Drop { reason } => {
            l0.sender.close(&reason);
            return Err(HublinkError::Handshake(
                HandshakeError::new(
                    HandshakeErrorCode::HandshakeFailed,
                    format!("connection dropped: {reason}"),
                )
                .with_peer(client_peer),
            ));
        }
        DeviceLookupResult::Revoked => {
            return Err(reject_with(
                noise,
                l0,
                HelloReject {
                    error: HandshakeErrorCode::DeviceRevoked,
                    proto: None,
                    api: None,
                    build: Some(opts.hello.build.clone()),
                },
                "device is revoked".into(),
                client_peer,
            ));
        }
        DeviceLookupResult::Unknown {
            allow_pairing: false,
        } => {
            return Err(reject_with(
                noise,
                l0,
                HelloReject {
                    error: HandshakeErrorCode::DeviceUnknown,
                    proto: None,
                    api: None,
                    build: Some(opts.hello.build.clone()),
                },
                "device is unknown".into(),
                client_peer,
            ));
        }
        DeviceLookupResult::Unknown {
            allow_pairing: true,
        } => (SessionMode::Pairing, None),
        DeviceLookupResult::Ok { device_id } => (SessionMode::Normal, Some(device_id)),
    };

    let negotiated = match negotiate_hello(&client_hello, &opts.hello) {
        NegotiationOutcome::Ok(n) => n,
        NegotiationOutcome::Err(code) => {
            return Err(reject_with(
                noise,
                l0,
                HelloReject {
                    error: code,
                    proto: Some(opts.hello.proto),
                    api: Some(opts.hello.api),
                    build: Some(opts.hello.build.clone()),
                },
                format!("negotiation failed: {}", code.as_str()),
                client_peer,
            ));
        }
    };

    let accept = HelloAccept {
        proto: negotiated.proto,
        api: negotiated.api,
        caps: negotiated.caps.clone(),
        build: opts.hello.build.clone(),
        mode: Some(mode),
        peer: Some(PeerRanges {
            proto: opts.hello.proto,
            api: opts.hello.api,
        }),
    };
    let accept_bytes = encode_hello_reply(&HelloReply::Accept(accept))?;
    let (msg2, result) = noise.write_message_2(&accept_bytes)?;
    let ciphers = result.derive_per_lane_ciphers(Role::Responder);
    let handshake_hash = result.handshake_hash;
    let verify_key = derive_session_verify_key(&handshake_hash);
    drop(result);

    let transport_kind = l0.sender.kind().clone();
    let single_pipe = l0.sender.is_single_pipe();
    let max_frame = l0
        .sender
        .max_message()
        .min(MAX_WIRE_FRAME)
        .saturating_sub(ENCRYPTED_OVERHEAD);

    let mut mux_opts = opts
        .mux
        .unwrap_or_else(|| MuxOptions::new(Role::Responder, single_pipe));
    mux_opts.role = Role::Responder;
    mux_opts.single_pipe = single_pipe;
    mux_opts.max_frame_bytes = mux_opts.max_frame_bytes.min(max_frame);

    let (engine, mux, incoming_streams, session_messages) = MuxEngine::new(mux_opts)?;

    // Send Noise msg2 BEFORE starting outbound encrypted frames, while `l0.events`
    // is handed straight to the encrypted mux driver so zero pipelined client frames are missed.
    let mut pre_queued = pre_queued;
    send_control_handshake_msg(
        &mut l0,
        Bytes::from(msg2),
        &mut pre_queued,
        opts.handshake_timeout,
        "Noise msg2",
    )
    .await?;
    spawn_l0_mux_driver(l0, engine, Some(ciphers), Some(pre_queued));

    Ok(HublinkSession {
        role: Role::Responder,
        transport_kind,
        encrypted: true,
        mode,
        proto: negotiated.proto,
        api: negotiated.api,
        caps: negotiated.caps,
        peer_build: client_hello.build,
        peer_static_pub_key: Some(remote_static_pub_key),
        device_id,
        handshake_hash: Some(handshake_hash),
        verify_key: Some(verify_key),
        mux,
        incoming_streams,
        session_messages,
    })
}

/// Opens an unencrypted L1-only hublink session directly over an L0 transport
/// (for built-in local stdio channels in Stage 2B-2).
pub fn open_l1_only_session(
    l0: L0Transport,
    opts: MuxOptions,
    proto: u32,
    api: u32,
    caps: Vec<String>,
) -> Result<HublinkSession, HublinkError> {
    let role = opts.role;
    let transport_kind = l0.sender.kind().clone();
    let (mux, incoming_streams, session_messages) = Multiplexer::spawn_l1_only(l0, opts)?;
    Ok(HublinkSession {
        role,
        transport_kind,
        encrypted: false,
        mode: SessionMode::Normal,
        proto,
        api,
        caps,
        peer_build: String::new(),
        peer_static_pub_key: None,
        device_id: None,
        handshake_hash: None,
        verify_key: None,
        mux,
        incoming_streams,
        session_messages,
    })
}
