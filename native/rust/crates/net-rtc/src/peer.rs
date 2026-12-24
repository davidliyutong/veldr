//! Standalone async L0 WebRTC peer (`RtcPeer`) built on `RtcCore` (`str0m`)
//! and a tokio UDP + STUN/TURN socket loop.

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use bytes::Bytes;
use net_hublink::LaneClass;
use str0m::channel::ChannelConfig;
use str0m::net::{Protocol, Receive};
use str0m::Candidate;
use tokio::sync::{mpsc, oneshot};

use crate::core::{ChannelWriteResult, CoreAction, RtcCore};
use crate::error::RtcError;
use crate::ice_gather::{bind_local_sockets, BoundSocket, GatherPacketOutcome, IceGatherer};
use crate::protocol::{
    RtcEvent, RtcIceCandidate, RtcOpenInfo, RtcSessionConfig, RtcSessionDescription,
};

enum PeerCmd {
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
    Send {
        lane: LaneClass,
        payload: Bytes,
        reply: oneshot::Sender<Result<(), RtcError>>,
    },
    LocalIceUfrag {
        reply: oneshot::Sender<String>,
    },
    Close {
        reason: String,
    },
    /// Test/diagnostic hooks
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

/// Incoming binary DataChannel payload on one of the 3 hublink lanes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanePacket {
    pub lane: LaneClass,
    pub payload: Bytes,
}

/// Pure L0 WebRTC peer handle managing 3 ordered reliable DataChannels
/// (`control`, `events`, `bulk`) over UDP/ICE/DTLS/SCTP.
pub struct RtcPeer {
    cmd_tx: mpsc::UnboundedSender<PeerCmd>,
    events_rx: mpsc::UnboundedReceiver<RtcEvent>,
    data_rx: mpsc::UnboundedReceiver<LanePacket>,
}

/// Cloneable signaling/control handle detached from the event/data receivers.
#[derive(Clone)]
pub struct RtcPeerControl {
    cmd_tx: mpsc::UnboundedSender<PeerCmd>,
}

impl RtcPeerControl {
    pub async fn create_offer(&self, ice_restart: bool) -> Result<RtcSessionDescription, RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(PeerCmd::CreateOffer {
                ice_restart,
                reply: tx,
            })
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?
    }

    pub async fn ice_restart(&self) -> Result<RtcSessionDescription, RtcError> {
        self.create_offer(true).await
    }

    pub async fn create_answer(&self) -> Result<RtcSessionDescription, RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(PeerCmd::CreateAnswer { reply: tx })
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?
    }

    pub async fn set_remote_description(
        &self,
        desc: RtcSessionDescription,
    ) -> Result<(), RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(PeerCmd::SetRemoteDescription { desc, reply: tx })
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?
    }

    pub async fn add_ice_candidate(&self, cand: RtcIceCandidate) -> Result<(), RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(PeerCmd::AddIceCandidate { cand, reply: tx })
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?
    }

    pub async fn send(&self, lane: LaneClass, payload: Bytes) -> Result<(), RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(PeerCmd::Send {
                lane,
                payload,
                reply: tx,
            })
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?
    }

    pub async fn local_ice_ufrag(&self) -> Result<String, RtcError> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(PeerCmd::LocalIceUfrag { reply: tx })
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))?;
        rx.await
            .map_err(|_| RtcError::SessionClosed("peer stopped".into()))
    }

    pub fn close(&self, reason: &str) {
        let _ = self.cmd_tx.send(PeerCmd::Close {
            reason: reason.to_string(),
        });
    }

    pub fn close_lane_channel(&self, lane: LaneClass) {
        let _ = self.cmd_tx.send(PeerCmd::CloseLaneChannel { lane });
    }

    pub fn open_custom_channel(&self, config: ChannelConfig) {
        let _ = self.cmd_tx.send(PeerCmd::OpenCustomChannel { config });
    }

    pub fn simulate_connection_state(&self, state: &'static str) {
        let _ = self.cmd_tx.send(PeerCmd::SimulateConnectionState { state });
    }
}

impl RtcPeer {
    /// Spawns a new L0 WebRTC peer with bound local UDP sockets and optional STUN/TURN gathering.
    pub async fn spawn(cfg: RtcSessionConfig) -> Result<Self, RtcError> {
        let sockets = bind_local_sockets(cfg.include_loopback).await?;
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (events_tx, events_rx) = mpsc::unbounded_channel();
        let (data_tx, data_rx) = mpsc::unbounded_channel();

        tokio::spawn(run_peer_loop(cfg, sockets, cmd_rx, events_tx, data_tx));

        Ok(Self {
            cmd_tx,
            events_rx,
            data_rx,
        })
    }

    pub fn control(&self) -> RtcPeerControl {
        RtcPeerControl {
            cmd_tx: self.cmd_tx.clone(),
        }
    }

    pub async fn create_offer(&self, ice_restart: bool) -> Result<RtcSessionDescription, RtcError> {
        self.control().create_offer(ice_restart).await
    }

    pub async fn ice_restart(&self) -> Result<RtcSessionDescription, RtcError> {
        self.control().ice_restart().await
    }

    pub async fn create_answer(&self) -> Result<RtcSessionDescription, RtcError> {
        self.control().create_answer().await
    }

    pub async fn set_remote_description(
        &self,
        desc: RtcSessionDescription,
    ) -> Result<(), RtcError> {
        self.control().set_remote_description(desc).await
    }

    pub async fn add_ice_candidate(&self, cand: RtcIceCandidate) -> Result<(), RtcError> {
        self.control().add_ice_candidate(cand).await
    }

    pub async fn send(&self, lane: LaneClass, payload: Bytes) -> Result<(), RtcError> {
        self.control().send(lane, payload).await
    }

    pub fn close(&self, reason: &str) {
        self.control().close(reason);
    }

    pub async fn next_event(&mut self) -> Option<RtcEvent> {
        self.events_rx.recv().await
    }

    pub async fn next_data(&mut self) -> Option<LanePacket> {
        self.data_rx.recv().await
    }

    /// Waits for `RtcEvent::Open` (returning all buffered non-open events via callback if desired).
    pub async fn wait_for_open(&mut self, timeout: Duration) -> Result<RtcOpenInfo, RtcError> {
        let fut = async {
            while let Some(ev) = self.events_rx.recv().await {
                match ev {
                    RtcEvent::Open { max_message, lanes } => {
                        return Ok(RtcOpenInfo { max_message, lanes });
                    }
                    RtcEvent::Closed { reason } => return Err(RtcError::SessionClosed(reason)),
                    _ => {}
                }
            }
            Err(RtcError::SessionClosed("event stream ended".into()))
        };
        tokio::time::timeout(timeout, fut)
            .await
            .map_err(|_| RtcError::Timeout("timed out waiting for WebRTC open".into()))?
    }

    /// Splits this peer into `(control, events_rx, data_rx)`.
    pub fn split(
        self,
    ) -> (
        RtcPeerControl,
        mpsc::UnboundedReceiver<RtcEvent>,
        mpsc::UnboundedReceiver<LanePacket>,
    ) {
        (
            RtcPeerControl {
                cmd_tx: self.cmd_tx,
            },
            self.events_rx,
            self.data_rx,
        )
    }
}

pub(crate) struct UdpPacketIn {
    pub local_addr: SocketAddr,
    pub from: SocketAddr,
    pub data: Vec<u8>,
}

pub(crate) fn spawn_udp_readers(
    sockets: &[BoundSocket],
) -> (
    mpsc::UnboundedReceiver<UdpPacketIn>,
    Vec<tokio::task::JoinHandle<()>>,
) {
    let (tx, rx) = mpsc::unbounded_channel();
    let mut handles = Vec::with_capacity(sockets.len());
    for bound in sockets {
        let sock = bound.socket.clone();
        let local_addr = bound.local_addr;
        let tx = tx.clone();
        handles.push(tokio::spawn(async move {
            let mut buf = vec![0u8; 65_536];
            while let Ok((n, from)) = sock.recv_from(&mut buf).await {
                if tx
                    .send(UdpPacketIn {
                        local_addr,
                        from,
                        data: buf[..n].to_vec(),
                    })
                    .is_err()
                {
                    break;
                }
            }
        }));
    }
    (rx, handles)
}

pub(crate) async fn send_transmit(
    sockets: &[BoundSocket],
    gatherer: &mut IceGatherer,
    transmit: str0m::net::Transmit,
    now: Instant,
) {
    if let Some((sock_idx, turn_srv, pkts)) = gatherer.maybe_wrap_turn_send(
        transmit.source,
        transmit.destination,
        &transmit.contents,
        now,
    ) {
        if let Some(bound) = sockets.get(sock_idx) {
            for pkt in pkts {
                let _ = bound.socket.send_to(&pkt, turn_srv).await;
            }
        }
        return;
    }

    let bound = sockets
        .iter()
        .find(|b| b.local_addr == transmit.source)
        .or_else(|| {
            sockets
                .iter()
                .find(|b| b.local_addr.is_ipv4() == transmit.destination.is_ipv4())
        })
        .or_else(|| sockets.first());

    if let Some(b) = bound {
        let _ = b
            .socket
            .send_to(&transmit.contents, transmit.destination)
            .await;
    }
}

async fn run_peer_loop(
    cfg: RtcSessionConfig,
    sockets: Vec<BoundSocket>,
    mut cmd_rx: mpsc::UnboundedReceiver<PeerCmd>,
    events_tx: mpsc::UnboundedSender<RtcEvent>,
    data_tx: mpsc::UnboundedSender<LanePacket>,
) {
    let now = Instant::now();
    let mut core = RtcCore::new(&cfg, now);
    let mut gatherer = IceGatherer::new();

    let (mut udp_rx, reader_handles) = spawn_udp_readers(&sockets);
    let mut cmd_closed = false;
    let mut udp_closed = false;

    for bound in &sockets {
        if let Ok(cand) = Candidate::host(bound.local_addr, Protocol::Udp) {
            core.add_local_candidate(cand);
        }
    }
    if cfg.ice_servers.is_empty() {
        core.mark_gathering_complete();
    } else {
        gatherer
            .start_gathering(&cfg.ice_servers, &sockets, cfg.include_loopback)
            .await;
    }
    type PendingSend = (Bytes, oneshot::Sender<Result<(), RtcError>>);
    let mut pending_sends: [std::collections::VecDeque<PendingSend>; 3] = Default::default();

    loop {
        // Flush any queued L0 sends on writable lanes.
        for lane in LaneClass::ALL {
            let idx = lane.index();
            while core.lane_writable(lane) {
                let Some((payload, reply)) = pending_sends[idx].pop_front() else {
                    break;
                };
                match core.try_send_lane(lane, &payload) {
                    Ok(ChannelWriteResult::Sent) => {
                        let _ = reply.send(Ok(()));
                    }
                    Ok(ChannelWriteResult::Backpressured) => {
                        let _ = reply.send(Ok(()));
                        break;
                    }
                    Ok(ChannelWriteResult::WouldBlock) => {
                        pending_sends[idx].push_front((payload, reply));
                        break;
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e));
                    }
                }
            }
        }

        // Drain all str0m outputs until next Timeout.
        let now = Instant::now();
        let next_timeout = loop {
            match core.poll_action(now) {
                CoreAction::Transmit(t) => {
                    send_transmit(&sockets, &mut gatherer, t, now).await;
                    core.check_lane_drain();
                }
                CoreAction::Event(ev) => {
                    let is_closed = matches!(ev, RtcEvent::Closed { .. });
                    let _ = events_tx.send(ev);
                    if is_closed {
                        for q in &mut pending_sends {
                            while let Some((_, tx)) = q.pop_front() {
                                let _ = tx.send(Err(RtcError::SessionClosed("closed".into())));
                            }
                        }
                        for h in reader_handles {
                            h.abort();
                        }
                        return;
                    }
                }
                CoreAction::Data { lane, payload } => {
                    let _ = data_tx.send(LanePacket { lane, payload });
                }
                CoreAction::LaneWritable(_) => {}
                CoreAction::Timeout(t) => break t,
            }
        };

        if core.is_closed() {
            for h in reader_handles {
                h.abort();
            }
            return;
        }

        // TURN refreshes if due.
        for (sock_idx, srv, pkt) in gatherer.poll_turn_refreshes(now) {
            if let Some(b) = sockets.get(sock_idx) {
                let _ = b.socket.send_to(&pkt, srv).await;
            }
        }

        let sleep_dur = next_timeout.saturating_duration_since(Instant::now());
        let timer = tokio::time::sleep(sleep_dur);
        tokio::pin!(timer);

        tokio::select! {
            biased;
            cmd = cmd_rx.recv(), if !cmd_closed => {
                match cmd {
                    Some(PeerCmd::CreateOffer { ice_restart, reply }) => {
                        let _ = reply.send(core.create_offer(ice_restart));
                    }
                    Some(PeerCmd::CreateAnswer { reply }) => {
                        let _ = reply.send(core.create_answer());
                    }
                    Some(PeerCmd::SetRemoteDescription { desc, reply }) => {
                        let _ = reply.send(core.set_remote_description(desc));
                    }
                    Some(PeerCmd::AddIceCandidate { cand, reply }) => {
                        let _ = reply.send(core.add_ice_candidate(cand));
                    }
                    Some(PeerCmd::Send { lane, payload, reply }) => {
                        if !core.is_open() {
                            let _ = reply.send(Err(RtcError::LaneNotOpen(lane.as_str())));
                        } else if !pending_sends[lane.index()].is_empty() || !core.lane_writable(lane) {
                            pending_sends[lane.index()].push_back((payload, reply));
                        } else {
                            match core.try_send_lane(lane, &payload) {
                                Ok(ChannelWriteResult::Sent | ChannelWriteResult::Backpressured) => {
                                    let _ = reply.send(Ok(()));
                                }
                                Ok(ChannelWriteResult::WouldBlock) => {
                                    pending_sends[lane.index()].push_back((payload, reply));
                                }
                                Err(e) => {
                                    let _ = reply.send(Err(e));
                                }
                            }
                        }
                    }
                    Some(PeerCmd::LocalIceUfrag { reply }) => {
                        let _ = reply.send(core.local_ice_ufrag());
                    }
                    Some(PeerCmd::Close { reason }) => {
                        core.close(&reason);
                    }
                    Some(PeerCmd::CloseLaneChannel { lane }) => {
                        core.close_lane_channel(lane);
                    }
                    Some(PeerCmd::OpenCustomChannel { config }) => {
                        let _ = core.open_custom_channel(config);
                    }
                    Some(PeerCmd::SimulateConnectionState { state }) => {
                        core.handle_connection_state(state, Instant::now());
                    }
                    None => {
                        cmd_closed = true;
                        core.close("handle_dropped");
                    }
                }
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
            _ = &mut timer => {
                core.handle_timeout(Instant::now());
            }
        }
    }
}
