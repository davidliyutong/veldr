//! Direct in-memory fusion of `str0m` WebRTC (`RtcCore`) + `net-hublink`
//! (Noise IK L2 + 3-lane L1 Multiplexer) inside a single async event loop:
//! ZERO stdio framing, ZERO intermediate pipe copies, and native SCTP
//! backpressure gating individual L1 Mux lanes with strict Noise nonce ordering.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use net_hublink::{
    decode_hello, decode_hello_reply, derive_session_verify_key, encode_hello, encode_hello_reply,
    negotiate_hello, validate_client_hello_reply, BoundedLaneQueue, ClientSessionOptions,
    DeviceLookupResult, FrameCommit, HandshakeError, HandshakeErrorCode, Hello, HelloAccept,
    HelloReject, HelloReply, HublinkError, HublinkSession, LaneClass, MuxEngine, MuxOptions,
    NegotiationOutcome, NoiseIKInitiator, NoiseIKResponder, PeerMetadata, PeerRanges,
    PerLaneCiphers, PollOutbound, Role, ServerSessionOptions, SessionMode, TransportKind,
    DEFAULT_PENDING_BYTES, DH_LEN, ENCRYPTED_OVERHEAD, HUBLINK_PROLOGUE, MAX_PENDING_MESSAGES,
    MAX_WIRE_FRAME,
};
use str0m::channel::ChannelConfig;
use str0m::net::{Protocol, Receive};
use str0m::Candidate;
use tokio::sync::{mpsc, oneshot, Notify};

use crate::core::{ChannelWriteResult, CoreAction, RtcCore};
use crate::error::RtcError;
use crate::ice_gather::{bind_local_sockets, BoundSocket, GatherPacketOutcome, IceGatherer};
use crate::peer::{send_transmit, spawn_udp_readers};
use crate::protocol::{
    RtcEvent, RtcIceCandidate, RtcRole, RtcSessionConfig, RtcSessionDescription,
};

type LookupFuture = Pin<Box<dyn Future<Output = Result<DeviceLookupResult, String>> + Send>>;

type LookupFn = Box<dyn FnOnce([u8; DH_LEN], Hello) -> LookupFuture + Send>;

enum FusedCmd {
    CreateOffer {
        ice_restart: bool,
        reply: oneshot::Sender<Result<RtcSessionDescription, RtcError>>,
    },
    CreateAnswer {
        reply: oneshot::Sender<Result<RtcSessionDescription, RtcError>>,
    },
    SetRemoteDescription {
        desc: RtcSessionDescription,
        reply: oneshot::Sender<Result<(), RtcError>>,
    },
    AddIceCandidate {
        cand: RtcIceCandidate,
        reply: oneshot::Sender<Result<(), RtcError>>,
    },
    LocalIceUfrag {
        reply: oneshot::Sender<String>,
    },
    Close {
        reason: String,
    },
    CloseLaneChannel {
        lane: LaneClass,
    },
    OpenCustomChannel {
        config: ChannelConfig,
    },
    SimulateConnectionState {
        state: &'static str,
    },
}

/// Signaling & ICE control handle for a fused [`RtcHublinkSession`].
/// Remains active for the entire session lifetime so in-place ICE restarts
/// work seamlessly without disturbing Noise CipherStates or open L1 streams.
#[derive(Clone)]
pub struct RtcSignalingHandle {
    cmd_tx: mpsc::UnboundedSender<FusedCmd>,
}

impl RtcSignalingHandle {
    pub async fn create_offer(&self, ice_restart: bool) -> Result<RtcSessionDescription, RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(FusedCmd::CreateOffer {
                ice_restart,
                reply: tx,
            })
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?
    }

    pub async fn ice_restart(&self) -> Result<RtcSessionDescription, RtcError> {
        self.create_offer(true).await
    }

    pub async fn create_answer(&self) -> Result<RtcSessionDescription, RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(FusedCmd::CreateAnswer { reply: tx })
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?
    }

    pub async fn set_remote_description(
        &self,
        desc: RtcSessionDescription,
    ) -> Result<(), RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(FusedCmd::SetRemoteDescription { desc, reply: tx })
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?
    }

    pub async fn add_ice_candidate(&self, cand: RtcIceCandidate) -> Result<(), RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(FusedCmd::AddIceCandidate { cand, reply: tx })
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?
    }

    pub async fn local_ice_ufrag(&self) -> Result<String, RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(FusedCmd::LocalIceUfrag { reply: tx })
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("session stopped".into()))
    }

    pub fn close(&self, reason: &str) {
        let _ = self.cmd_tx.send(FusedCmd::Close {
            reason: reason.to_string(),
        });
    }

    pub fn close_lane_channel(&self, lane: LaneClass) {
        let _ = self.cmd_tx.send(FusedCmd::CloseLaneChannel { lane });
    }

    pub fn open_custom_channel(&self, config: ChannelConfig) {
        let _ = self.cmd_tx.send(FusedCmd::OpenCustomChannel { config });
    }

    pub fn simulate_connection_state(&self, state: &'static str) {
        let _ = self
            .cmd_tx
            .send(FusedCmd::SimulateConnectionState { state });
    }
}

/// Handle returned when launching a fused WebRTC + Noise IK + L1 Mux session.
///
/// Drive WebRTC signaling through `signaling` & `events`, and await `session_rx`
/// to receive the authenticated [`HublinkSession`] once all 3 DataChannels open
/// and the in-memory Noise IK handshake completes.
pub struct RtcHublinkSession {
    pub signaling: RtcSignalingHandle,
    pub events: mpsc::UnboundedReceiver<RtcEvent>,
    pub session_rx: oneshot::Receiver<Result<HublinkSession, RtcError>>,
}

impl RtcHublinkSession {
    /// Starts an Offerer (Noise IK Initiator) fused WebRTC + Hublink session.
    pub async fn start_client(
        mut rtc_cfg: RtcSessionConfig,
        client_opts: ClientSessionOptions,
    ) -> Result<Self, RtcError> {
        rtc_cfg.role = RtcRole::Offerer;
        let sockets = bind_local_sockets(rtc_cfg.include_loopback).await?;
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (session_tx, session_rx) = oneshot::channel();

        tokio::spawn(run_fused_loop(
            rtc_cfg,
            sockets,
            FusedRoleConfig::Client(client_opts),
            cmd_rx,
            events_tx,
            session_tx,
        ));

        Ok(Self {
            signaling: RtcSignalingHandle { cmd_tx },
            events: events_rx,
            session_rx,
        })
    }

    /// Starts an Answerer (Noise IK Responder) fused WebRTC + Hublink session.
    pub async fn start_server<F, Fut>(
        mut rtc_cfg: RtcSessionConfig,
        server_opts: ServerSessionOptions,
        lookup_device: F,
    ) -> Result<Self, RtcError>
    where
        F: FnOnce([u8; DH_LEN], Hello) -> Fut + Send + 'static,
        Fut: Future<Output = Result<DeviceLookupResult, String>> + Send + 'static,
    {
        rtc_cfg.role = RtcRole::Answerer;
        let sockets = bind_local_sockets(rtc_cfg.include_loopback).await?;
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (session_tx, session_rx) = oneshot::channel();

        let boxed: LookupFn = Box::new(move |pk, hello| Box::pin(lookup_device(pk, hello)));

        tokio::spawn(run_fused_loop(
            rtc_cfg,
            sockets,
            FusedRoleConfig::Server {
                opts: server_opts,
                lookup: boxed,
            },
            cmd_rx,
            events_tx,
            session_tx,
        ));

        Ok(Self {
            signaling: RtcSignalingHandle { cmd_tx },
            events: events_rx,
            session_rx,
        })
    }
}

enum FusedRoleConfig {
    Client(ClientSessionOptions),
    Server {
        opts: ServerSessionOptions,
        lookup: LookupFn,
    },
}

struct EstablishedMux {
    ciphers: PerLaneCiphers,
    engine: MuxEngine,
    wake: Arc<Notify>,
    max_wire: usize,
    /// Single-slot already-encrypted wire frame per lane so a `WouldBlock` on
    /// `str0m` SCTP never skips or reorders a Noise nonce.
    pending_wire: [Option<(Bytes, Option<FrameCommit>)>; 3],
}

enum FusedPhase {
    WaitingForRtcOpen {
        config: Option<FusedRoleConfig>,
        queued: [BoundedLaneQueue; 3],
    },
    ClientAwaitingMsg2 {
        noise: NoiseIKInitiator,
        opts: ClientSessionOptions,
        deadline: Instant,
        queued: [BoundedLaneQueue; 3],
    },
    ServerAwaitingMsg1 {
        noise: NoiseIKResponder,
        opts: ServerSessionOptions,
        lookup: LookupFn,
        deadline: Instant,
        queued: [BoundedLaneQueue; 3],
    },
    ServerAwaitingLookup {
        noise: NoiseIKResponder,
        opts: ServerSessionOptions,
        client_hello: Hello,
        client_peer: PeerMetadata,
        remote_static_pub_key: [u8; DH_LEN],
        deadline: Instant,
        queued: [BoundedLaneQueue; 3],
        lookup_fut: LookupFuture,
    },
    /// Server rejected client with an encrypted HelloReject; waiting for grace delay to flush.
    RejectDraining {
        close_at: Instant,
        reason: String,
    },
    Established(Box<EstablishedMux>),
    Closed,
}

fn new_pre_queues() -> [BoundedLaneQueue; 3] {
    [
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
        BoundedLaneQueue::new(DEFAULT_PENDING_BYTES, MAX_PENDING_MESSAGES),
    ]
}

async fn run_fused_loop(
    rtc_cfg: RtcSessionConfig,
    sockets: Vec<BoundSocket>,
    role_cfg: FusedRoleConfig,
    mut cmd_rx: mpsc::UnboundedReceiver<FusedCmd>,
    events_tx: mpsc::UnboundedSender<RtcEvent>,
    session_tx: oneshot::Sender<Result<HublinkSession, RtcError>>,
) {
    let now = Instant::now();
    let mut core = RtcCore::new(&rtc_cfg, now);
    let mut gatherer = IceGatherer::new();
    let mut session_tx = Some(session_tx);
    let mut phase = FusedPhase::WaitingForRtcOpen {
        config: Some(role_cfg),
        queued: new_pre_queues(),
    };
    let idle_wake = Arc::new(Notify::new());

    let (mut udp_rx, reader_handles) = spawn_udp_readers(&sockets);
    let mut cmd_closed = false;
    let mut udp_closed = false;

    for bound in &sockets {
        if let Ok(cand) = Candidate::host(bound.local_addr, Protocol::Udp) {
            core.add_local_candidate(cand);
        }
    }
    if rtc_cfg.ice_servers.is_empty() {
        core.mark_gathering_complete();
    } else {
        gatherer
            .start_gathering(&rtc_cfg.ice_servers, &sockets, rtc_cfg.include_loopback)
            .await;
    }

    loop {
        // 1. If established, pump outbound frames directly from MuxEngine -> PerLaneCiphers -> str0m SCTP.
        if let FusedPhase::Established(ref mut est) = phase {
            if est.engine.is_closed() {
                let reason = est
                    .engine
                    .close_reason()
                    .unwrap_or_else(|| "mux_closed".into());
                core.close(&reason);
            } else {
                flush_fused_outbound(&mut core, est);
            }
        }

        // 2. Drain all str0m outputs (transmits, events, incoming DataChannel payloads, drain signals).
        let now = Instant::now();
        let mut next_timeout = loop {
            match core.poll_action(now) {
                CoreAction::Transmit(t) => {
                    send_transmit(&sockets, &mut gatherer, t, now).await;
                    core.check_lane_drain();
                }
                CoreAction::LaneWritable(_) => {
                    if let FusedPhase::Established(ref mut est) = phase {
                        flush_fused_outbound(&mut core, est);
                    }
                }
                CoreAction::Event(ev) => {
                    let opened_max = if let RtcEvent::Open { max_message, .. } = &ev {
                        Some(*max_message)
                    } else {
                        None
                    };
                    let closed_reason = if let RtcEvent::Closed { ref reason } = ev {
                        Some(reason.clone())
                    } else {
                        None
                    };
                    let _ = events_tx.send(ev);

                    if let Some(max_msg) = opened_max {
                        on_rtc_open(
                            &mut core,
                            &mut phase,
                            &mut session_tx,
                            max_msg,
                            Instant::now(),
                        );
                    }
                    if let Some(reason) = closed_reason {
                        fail_or_close_fused(&mut phase, &mut session_tx, &reason);
                        for h in reader_handles {
                            h.abort();
                        }
                        return;
                    }
                }
                CoreAction::Data { lane, payload } => {
                    handle_fused_data(
                        &mut core,
                        &mut phase,
                        &mut session_tx,
                        lane,
                        payload,
                        Instant::now(),
                    );
                }
                CoreAction::Timeout(t) => break t,
            }
        };

        // Re-flush if incoming data generated immediate replies (e.g. PONG, CREDIT, Noise msg2).
        if let FusedPhase::Established(ref mut est) = phase {
            if est.engine.is_closed() {
                let reason = est
                    .engine
                    .close_reason()
                    .unwrap_or_else(|| "mux_closed".into());
                core.close(&reason);
                continue;
            }
            if flush_fused_outbound(&mut core, est) {
                // New SCTP packets were enqueued; loop immediately to transmit them!
                continue;
            }
        }

        if core.is_closed() {
            fail_or_close_fused(&mut phase, &mut session_tx, "closed");
            for h in reader_handles {
                h.abort();
            }
            return;
        }

        // Factor handshake or reject-drain deadlines into select timeout.
        let now = Instant::now();
        match &phase {
            FusedPhase::ClientAwaitingMsg2 { deadline, .. }
            | FusedPhase::ServerAwaitingMsg1 { deadline, .. }
            | FusedPhase::ServerAwaitingLookup { deadline, .. } => {
                if now >= *deadline {
                    core.close("handshake timeout");
                    continue;
                }
                if *deadline < next_timeout {
                    next_timeout = *deadline;
                }
            }
            FusedPhase::RejectDraining { close_at, reason } => {
                if now >= *close_at {
                    let r = reason.clone();
                    core.close(&r);
                    continue;
                }
                if *close_at < next_timeout {
                    next_timeout = *close_at;
                }
            }
            _ => {}
        }

        // TURN allocation refresh if due.
        for (sock_idx, srv, pkt) in gatherer.poll_turn_refreshes(now) {
            if let Some(b) = sockets.get(sock_idx) {
                let _ = b.socket.send_to(&pkt, srv).await;
            }
        }

        let wake_arc = match &phase {
            FusedPhase::Established(est) => est.wake.clone(),
            _ => idle_wake.clone(),
        };
        let mux_notified = wake_arc.notified();
        tokio::pin!(mux_notified);
        mux_notified.as_mut().enable();

        // Check once more after arming notify to guarantee zero missed wakeups.
        if let FusedPhase::Established(ref mut est) = phase {
            if est.engine.is_closed() || flush_fused_outbound(&mut core, est) {
                continue;
            }
        }

        let sleep_dur = next_timeout.saturating_duration_since(Instant::now());
        let timer = tokio::time::sleep(sleep_dur);
        tokio::pin!(timer);

        let awaiting_lookup = matches!(phase, FusedPhase::ServerAwaitingLookup { .. });

        tokio::select! {
            biased;
            cmd = cmd_rx.recv(), if !cmd_closed => {
                match cmd {
                    Some(FusedCmd::CreateOffer { ice_restart, reply }) => {
                        let _ = reply.send(core.create_offer(ice_restart));
                    }
                    Some(FusedCmd::CreateAnswer { reply }) => {
                        let _ = reply.send(core.create_answer());
                    }
                    Some(FusedCmd::SetRemoteDescription { desc, reply }) => {
                        let _ = reply.send(core.set_remote_description(desc));
                    }
                    Some(FusedCmd::AddIceCandidate { cand, reply }) => {
                        let _ = reply.send(core.add_ice_candidate(cand));
                    }
                    Some(FusedCmd::LocalIceUfrag { reply }) => {
                        let _ = reply.send(core.local_ice_ufrag());
                    }
                    Some(FusedCmd::Close { reason }) => {
                        core.close(&reason);
                    }
                    Some(FusedCmd::CloseLaneChannel { lane }) => {
                        core.close_lane_channel(lane);
                    }
                    Some(FusedCmd::OpenCustomChannel { config }) => {
                        let _ = core.open_custom_channel(config);
                    }
                    Some(FusedCmd::SimulateConnectionState { state }) => {
                        core.handle_connection_state(state, Instant::now());
                    }
                    None => {
                        cmd_closed = true;
                        // Signaling handle dropped; keep Established sessions and
                        // bounded RejectDraining flushes alive until they complete.
                        if !matches!(
                            phase,
                            FusedPhase::Established(_) | FusedPhase::RejectDraining { .. }
                        ) {
                            core.close("signaling_dropped");
                        }
                    }
                }
            }
            lookup_res = poll_server_lookup(&mut phase), if awaiting_lookup => {
                finish_server_lookup(
                    lookup_res,
                    &mut core,
                    &mut phase,
                    &mut session_tx,
                    Instant::now(),
                );
            }
            pkt = udp_rx.recv(), if !udp_closed => {
                match pkt {
                    Some(pkt) => {
                        let now = Instant::now();
                        match gatherer.handle_udp_packet(pkt.from, &pkt.data, now) {
                            GatherPacketOutcome::PassToRtc => {
                                if let Ok(recv) = Receive::new(Protocol::Udp, pkt.from, pkt.local_addr, &pkt.data) {
                                    core.handle_receive(now, recv);
                                }
                            }
                            GatherPacketOutcome::UnwrappedTurnData { peer_addr, relayed_addr, data } => {
                                if let Ok(recv) = Receive::new(Protocol::Udp, peer_addr, relayed_addr, &data) {
                                    core.handle_receive(now, recv);
                                }
                            }
                            GatherPacketOutcome::Consumed { new_candidate, outbound_reply } => {
                                if let Some((idx, dst, data)) = outbound_reply {
                                    if let Some(b) = sockets.get(idx) {
                                        let _ = b.socket.send_to(&data, dst).await;
                                    }
                                }
                                if let Some(cand) = new_candidate {
                                    core.add_local_candidate(cand);
                                }
                            }
                        }
                    }
                    None => {
                        udp_closed = true;
                        core.close("udp_closed");
                    }
                }
            }
            _ = &mut mux_notified => {}
            _ = &mut timer => {
                core.handle_timeout(Instant::now());
            }
        }
    }
}

async fn poll_server_lookup(phase: &mut FusedPhase) -> Result<DeviceLookupResult, String> {
    match phase {
        FusedPhase::ServerAwaitingLookup { lookup_fut, .. } => lookup_fut.as_mut().await,
        _ => std::future::pending().await,
    }
}

fn on_rtc_open(
    core: &mut RtcCore,
    phase: &mut FusedPhase,
    session_tx: &mut Option<oneshot::Sender<Result<HublinkSession, RtcError>>>,
    _max_msg: u32,
    now: Instant,
) {
    let FusedPhase::WaitingForRtcOpen { config, queued } = phase else {
        return;
    };
    let Some(cfg) = config.take() else {
        return;
    };
    let mut queued = std::mem::replace(queued, new_pre_queues());

    match cfg {
        FusedRoleConfig::Client(opts) => {
            let hello_bytes = match encode_hello(&opts.hello) {
                Ok(b) => b,
                Err(e) => {
                    if let Some(tx) = session_tx.take() {
                        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(e))));
                    }
                    core.close("bad_hello");
                    *phase = FusedPhase::Closed;
                    return;
                }
            };
            let mut noise = NoiseIKInitiator::with_ephemeral(
                opts.static_key_pair.clone(),
                opts.server_static_pub_key,
                HUBLINK_PROLOGUE,
                opts.ephemeral_key_pair.clone(),
            );
            let msg1 = match noise.write_message_1(&hello_bytes) {
                Ok(m) => m,
                Err(e) => {
                    if let Some(tx) = session_tx.take() {
                        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Crypto(e))));
                    }
                    core.close("noise_msg1_failed");
                    *phase = FusedPhase::Closed;
                    return;
                }
            };
            if let Err(e) = core.try_send_lane(LaneClass::Control, &msg1) {
                if let Some(tx) = session_tx.take() {
                    let _ = tx.send(Err(e));
                }
                core.close("send_msg1_failed");
                *phase = FusedPhase::Closed;
                return;
            }
            let deadline = now + opts.handshake_timeout;
            let early_ctrl = queued[LaneClass::Control.index()].pop();
            *phase = FusedPhase::ClientAwaitingMsg2 {
                noise,
                opts,
                deadline,
                queued,
            };
            if let Some(msg2) = early_ctrl {
                handle_fused_data(core, phase, session_tx, LaneClass::Control, msg2, now);
            }
        }
        FusedRoleConfig::Server { opts, lookup } => {
            let noise = NoiseIKResponder::with_ephemeral(
                opts.static_key_pair.clone(),
                HUBLINK_PROLOGUE,
                opts.ephemeral_key_pair.clone(),
            );
            let deadline = now + opts.handshake_timeout;
            let early_ctrl = queued[LaneClass::Control.index()].pop();
            *phase = FusedPhase::ServerAwaitingMsg1 {
                noise,
                opts,
                lookup,
                deadline,
                queued,
            };
            if let Some(msg1) = early_ctrl {
                handle_fused_data(core, phase, session_tx, LaneClass::Control, msg1, now);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn send_server_reject(
    noise: NoiseIKResponder,
    opts: &ServerSessionOptions,
    rej: HelloReject,
    detail: String,
    peer: PeerMetadata,
    core: &mut RtcCore,
    phase: &mut FusedPhase,
    session_tx: &mut Option<oneshot::Sender<Result<HublinkSession, RtcError>>>,
    now: Instant,
) {
    let code = rej.error;
    if let Ok(bytes) = encode_hello_reply(&HelloReply::Reject(rej)) {
        if let Ok((msg2, _)) = noise.write_message_2(&bytes) {
            let _ = core.try_send_lane(LaneClass::Control, &msg2);
        }
    }
    if let Some(tx) = session_tx.take() {
        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(
            HandshakeError::new(code, detail).with_peer(peer),
        ))));
    }
    *phase = FusedPhase::RejectDraining {
        close_at: now + opts.reject_close_delay,
        reason: code.as_str().to_string(),
    };
}

fn handle_fused_data(
    core: &mut RtcCore,
    phase: &mut FusedPhase,
    session_tx: &mut Option<oneshot::Sender<Result<HublinkSession, RtcError>>>,
    lane: LaneClass,
    payload: Bytes,
    now: Instant,
) {
    match phase {
        FusedPhase::WaitingForRtcOpen { queued, .. }
        | FusedPhase::ServerAwaitingLookup { queued, .. } => {
            if queued[lane.index()].push(payload).is_err() {
                core.close("pre_handler_overflow");
            }
        }
        FusedPhase::ClientAwaitingMsg2 { queued, .. } if lane != LaneClass::Control => {
            if queued[lane.index()].push(payload).is_err() {
                core.close("pre_handler_overflow");
            }
        }
        FusedPhase::ServerAwaitingMsg1 { queued, .. } if lane != LaneClass::Control => {
            if queued[lane.index()].push(payload).is_err() {
                core.close("pre_handler_overflow");
            }
        }
        FusedPhase::ClientAwaitingMsg2 { .. } => {
            let FusedPhase::ClientAwaitingMsg2 {
                noise,
                opts,
                mut queued,
                ..
            } = std::mem::replace(phase, FusedPhase::Closed)
            else {
                unreachable!()
            };

            let (decrypted, result) = match noise.read_message_2(&payload) {
                Ok(pair) => pair,
                Err(e) => {
                    if let Some(tx) = session_tx.take() {
                        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(
                            HandshakeError::new(HandshakeErrorCode::HandshakeFailed, e.to_string()),
                        ))));
                    }
                    core.close("noise handshake failed");
                    return;
                }
            };

            let reply = match decode_hello_reply(&decrypted) {
                Ok(r) => r,
                Err(e) => {
                    if let Some(tx) = session_tx.take() {
                        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(e))));
                    }
                    core.close("bad_hello");
                    return;
                }
            };

            let accept = match validate_client_hello_reply(reply, &opts.hello) {
                Ok(acc) => acc,
                Err((close_reason, e)) => {
                    if let Some(tx) = session_tx.take() {
                        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(e))));
                    }
                    core.close(close_reason);
                    return;
                }
            };

            let ciphers = result.derive_per_lane_ciphers(Role::Initiator);
            let handshake_hash = result.handshake_hash;
            let peer_static_pub_key = result.remote_static_pub_key;
            let verify_key = derive_session_verify_key(&handshake_hash);
            drop(result);

            let max_wire = (core.negotiated_max_message() as usize).min(MAX_WIRE_FRAME);
            let max_frame = max_wire.saturating_sub(ENCRYPTED_OVERHEAD);

            let mut mux_opts = opts
                .mux
                .unwrap_or_else(|| MuxOptions::new(Role::Initiator, false));
            mux_opts.role = Role::Initiator;
            mux_opts.single_pipe = false;
            mux_opts.max_frame_bytes = mux_opts.max_frame_bytes.min(max_frame);

            let Ok((mut engine, mux, incoming_streams, session_messages)) =
                MuxEngine::new(mux_opts)
            else {
                core.close("mux_init_failed");
                return;
            };
            let wake = engine.wake_handle();
            let mut ciphers = ciphers;

            // Drain any pipelined encrypted frames that raced on events/bulk during handshake!
            for q_lane in LaneClass::ALL {
                while let Some(wire) = queued[q_lane.index()].pop() {
                    match ciphers.decrypt_lane_frame(Some(q_lane), &wire) {
                        Ok((dec_lane, plain)) => engine.handle_incoming(dec_lane, plain, false),
                        Err(e) => {
                            let reason = e.to_string();
                            engine.on_transport_closed(&reason);
                            core.close(&reason);
                            return;
                        }
                    }
                }
            }

            let session = HublinkSession {
                role: Role::Initiator,
                transport_kind: TransportKind::Rtc,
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
            };

            *phase = FusedPhase::Established(Box::new(EstablishedMux {
                ciphers,
                engine,
                wake,
                max_wire,
                pending_wire: [None, None, None],
            }));

            if let Some(tx) = session_tx.take() {
                let _ = tx.send(Ok(session));
            }
        }
        FusedPhase::ServerAwaitingMsg1 { .. } => {
            let FusedPhase::ServerAwaitingMsg1 {
                mut noise,
                opts,
                lookup,
                deadline,
                queued,
            } = std::mem::replace(phase, FusedPhase::Closed)
            else {
                unreachable!()
            };

            let (client_payload, remote_static_pub_key) = match noise.read_message_1(&payload) {
                Ok(pair) => pair,
                Err(e) => {
                    if let Some(tx) = session_tx.take() {
                        let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(
                            HandshakeError::new(HandshakeErrorCode::HandshakeFailed, e.to_string()),
                        ))));
                    }
                    core.close("noise handshake failed");
                    return;
                }
            };

            let client_hello = match decode_hello(&client_payload) {
                Ok(h) => h,
                Err(_) => {
                    send_server_reject(
                        noise,
                        &opts,
                        HelloReject {
                            error: HandshakeErrorCode::BadHello,
                            proto: None,
                            api: None,
                            build: Some(opts.hello.build.clone()),
                        },
                        "client hello invalid".into(),
                        PeerMetadata::default(),
                        core,
                        phase,
                        session_tx,
                        now,
                    );
                    return;
                }
            };

            let client_peer = PeerMetadata {
                proto: Some(client_hello.proto),
                api: Some(client_hello.api),
                build: Some(client_hello.build.clone()),
            };

            // Hand device lookup off to the main select! loop so close(), UDP I/O,
            // str0m timers, and handshake_timeout remain live while lookup awaits JS.
            let lookup_fut = lookup(remote_static_pub_key, client_hello.clone());
            *phase = FusedPhase::ServerAwaitingLookup {
                noise,
                opts,
                client_hello,
                client_peer,
                remote_static_pub_key,
                deadline,
                queued,
                lookup_fut,
            };
        }
        FusedPhase::Established(est) => {
            match est.ciphers.decrypt_lane_frame(Some(lane), &payload) {
                Ok((dec_lane, plain)) => {
                    est.engine.handle_incoming(dec_lane, plain, false);
                }
                Err(e) => {
                    let reason = e.to_string();
                    est.engine.on_transport_closed(&reason);
                    core.close(&reason);
                }
            }
        }
        FusedPhase::RejectDraining { .. } | FusedPhase::Closed => {}
    }
}

fn finish_server_lookup(
    lookup_res: Result<DeviceLookupResult, String>,
    core: &mut RtcCore,
    phase: &mut FusedPhase,
    session_tx: &mut Option<oneshot::Sender<Result<HublinkSession, RtcError>>>,
    now: Instant,
) {
    let FusedPhase::ServerAwaitingLookup {
        noise,
        opts,
        client_hello,
        client_peer,
        remote_static_pub_key,
        mut queued,
        ..
    } = std::mem::replace(phase, FusedPhase::Closed)
    else {
        return;
    };

    let lookup_res = match lookup_res {
        Ok(r) => r,
        Err(msg) => {
            if let Some(tx) = session_tx.take() {
                let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(
                    HandshakeError::new(HandshakeErrorCode::HandshakeFailed, msg)
                        .with_peer(client_peer),
                ))));
            }
            core.close("device lookup failed");
            return;
        }
    };

    let (mode, device_id) = match lookup_res {
        DeviceLookupResult::Drop { reason } => {
            if let Some(tx) = session_tx.take() {
                let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(
                    HandshakeError::new(
                        HandshakeErrorCode::HandshakeFailed,
                        format!("connection dropped: {reason}"),
                    )
                    .with_peer(client_peer),
                ))));
            }
            core.close(&reason);
            return;
        }
        DeviceLookupResult::Revoked => {
            send_server_reject(
                noise,
                &opts,
                HelloReject {
                    error: HandshakeErrorCode::DeviceRevoked,
                    proto: None,
                    api: None,
                    build: Some(opts.hello.build.clone()),
                },
                "device is revoked".into(),
                client_peer,
                core,
                phase,
                session_tx,
                now,
            );
            return;
        }
        DeviceLookupResult::Unknown {
            allow_pairing: false,
        } => {
            send_server_reject(
                noise,
                &opts,
                HelloReject {
                    error: HandshakeErrorCode::DeviceUnknown,
                    proto: None,
                    api: None,
                    build: Some(opts.hello.build.clone()),
                },
                "device is unknown".into(),
                client_peer,
                core,
                phase,
                session_tx,
                now,
            );
            return;
        }
        DeviceLookupResult::Unknown {
            allow_pairing: true,
        } => (SessionMode::Pairing, None),
        DeviceLookupResult::Ok { device_id } => (SessionMode::Normal, Some(device_id)),
    };

    let negotiated = match negotiate_hello(&client_hello, &opts.hello) {
        NegotiationOutcome::Ok(n) => n,
        NegotiationOutcome::Err(code) => {
            send_server_reject(
                noise,
                &opts,
                HelloReject {
                    error: code,
                    proto: Some(opts.hello.proto),
                    api: Some(opts.hello.api),
                    build: Some(opts.hello.build.clone()),
                },
                format!("negotiation failed: {}", code.as_str()),
                client_peer,
                core,
                phase,
                session_tx,
                now,
            );
            return;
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
    let accept_bytes = match encode_hello_reply(&HelloReply::Accept(accept)) {
        Ok(b) => b,
        Err(e) => {
            if let Some(tx) = session_tx.take() {
                let _ = tx.send(Err(RtcError::Hublink(HublinkError::Handshake(e))));
            }
            core.close("bad_hello");
            return;
        }
    };

    let (msg2, result) = match noise.write_message_2(&accept_bytes) {
        Ok(pair) => pair,
        Err(e) => {
            if let Some(tx) = session_tx.take() {
                let _ = tx.send(Err(RtcError::Hublink(HublinkError::Crypto(e))));
            }
            core.close("noise_msg2_failed");
            return;
        }
    };

    let mut ciphers = result.derive_per_lane_ciphers(Role::Responder);
    let handshake_hash = result.handshake_hash;
    let verify_key = derive_session_verify_key(&handshake_hash);
    drop(result);

    let max_wire = (core.negotiated_max_message() as usize).min(MAX_WIRE_FRAME);
    let max_frame = max_wire.saturating_sub(ENCRYPTED_OVERHEAD);

    let mut mux_opts = opts
        .mux
        .unwrap_or_else(|| MuxOptions::new(Role::Responder, false));
    mux_opts.role = Role::Responder;
    mux_opts.single_pipe = false;
    mux_opts.max_frame_bytes = mux_opts.max_frame_bytes.min(max_frame);

    let Ok((mut engine, mux, incoming_streams, session_messages)) = MuxEngine::new(mux_opts) else {
        core.close("mux_init_failed");
        return;
    };
    let wake = engine.wake_handle();

    // Write Noise msg2 on control DataChannel BEFORE any encrypted L1 frames.
    if let Err(e) = core.try_send_lane(LaneClass::Control, &msg2) {
        if let Some(tx) = session_tx.take() {
            let _ = tx.send(Err(e));
        }
        core.close("send_msg2_failed");
        return;
    }

    // Drain any pipelined encrypted frames queued during handshake/lookup.
    for q_lane in LaneClass::ALL {
        while let Some(wire) = queued[q_lane.index()].pop() {
            match ciphers.decrypt_lane_frame(Some(q_lane), &wire) {
                Ok((dec_lane, plain)) => engine.handle_incoming(dec_lane, plain, false),
                Err(e) => {
                    let reason = e.to_string();
                    engine.on_transport_closed(&reason);
                    core.close(&reason);
                    return;
                }
            }
        }
    }

    let session = HublinkSession {
        role: Role::Responder,
        transport_kind: TransportKind::Rtc,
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
    };

    *phase = FusedPhase::Established(Box::new(EstablishedMux {
        ciphers,
        engine,
        wake,
        max_wire,
        pending_wire: [None, None, None],
    }));

    if let Some(tx) = session_tx.take() {
        let _ = tx.send(Ok(session));
    }
}

/// Pumps outbound frames directly from `MuxEngine` through `PerLaneCiphers` into
/// `str0m` DataChannels, respecting per-lane SCTP backpressure and preserving
/// exact Noise nonce sequence via single-slot `pending_wire[lane]`.
/// Returns `true` if any packet was written to `str0m`.
fn flush_fused_outbound(core: &mut RtcCore, est: &mut EstablishedMux) -> bool {
    let mut sent_any = false;

    // 1. Flush any single-slot already-encrypted pending wire frames first.
    for lane in LaneClass::ALL {
        let idx = lane.index();
        if !core.lane_writable(lane) {
            continue;
        }
        if let Some((wire, commit)) = est.pending_wire[idx].take() {
            match core.try_send_lane(lane, &wire) {
                Ok(ChannelWriteResult::Sent | ChannelWriteResult::Backpressured) => {
                    sent_any = true;
                    if let Some(c) = commit {
                        est.engine.commit_frame(c);
                    }
                }
                Ok(ChannelWriteResult::WouldBlock) => {
                    est.pending_wire[idx] = Some((wire, commit));
                }
                Err(err) => {
                    let msg = err.to_string();
                    if let Some(c) = commit {
                        est.engine.fail_frame(c, &msg);
                    }
                    est.engine.on_transport_closed(&msg);
                    core.close(&msg);
                    return sent_any;
                }
            }
        }
    }

    // 2. Poll new plaintext frames from MuxEngine on writable lanes with empty pending slot.
    loop {
        let writable = [
            core.lane_writable(LaneClass::Control) && est.pending_wire[0].is_none(),
            core.lane_writable(LaneClass::Events) && est.pending_wire[1].is_none(),
            core.lane_writable(LaneClass::Bulk) && est.pending_wire[2].is_none(),
        ];
        if !writable[0] && !writable[1] && !writable[2] {
            break;
        }
        match est.engine.poll_outbound(writable) {
            PollOutbound::None | PollOutbound::YieldBulk => break,
            PollOutbound::Frame {
                lane,
                frame,
                commit,
            } => {
                let wire = match est.ciphers.encrypt_lane_frame(lane, &frame, est.max_wire) {
                    Ok(w) => w,
                    Err(err) => {
                        let msg = err.to_string();
                        if let Some(c) = commit {
                            est.engine.fail_frame(c, &msg);
                        }
                        est.engine.on_transport_closed(&msg);
                        core.close(&msg);
                        return sent_any;
                    }
                };
                match core.try_send_lane(lane, &wire) {
                    Ok(ChannelWriteResult::Sent | ChannelWriteResult::Backpressured) => {
                        sent_any = true;
                        if let Some(c) = commit {
                            est.engine.commit_frame(c);
                        }
                    }
                    Ok(ChannelWriteResult::WouldBlock) => {
                        est.pending_wire[lane.index()] = Some((wire, commit));
                    }
                    Err(err) => {
                        let msg = err.to_string();
                        if let Some(c) = commit {
                            est.engine.fail_frame(c, &msg);
                        }
                        est.engine.on_transport_closed(&msg);
                        core.close(&msg);
                        return sent_any;
                    }
                }
            }
        }
    }

    sent_any
}

fn fail_or_close_fused(
    phase: &mut FusedPhase,
    session_tx: &mut Option<oneshot::Sender<Result<HublinkSession, RtcError>>>,
    reason: &str,
) {
    if let FusedPhase::Established(ref mut est) = phase {
        est.engine.on_transport_closed(reason);
    }
    *phase = FusedPhase::Closed;
    if let Some(tx) = session_tx.take() {
        let _ = tx.send(Err(RtcError::SessionClosed(reason.to_string())));
    }
}
