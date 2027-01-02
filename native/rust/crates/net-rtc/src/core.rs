//! Shared sans-IO `str0m` WebRTC core (`RtcCore`) enforcing the 3-lane
//! hublink DataChannel contract, SCTP maxMessageSize negotiation, per-lane
//! backpressure, in-place ICE restart, 128-entry remote ICE candidate queue,
//! and 15-second `failed` connection grace period.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use bytes::Bytes;
use net_hublink::LaneClass;
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

use crate::crypto::pure_rust_crypto_provider;
use crate::error::RtcError;
use crate::protocol::{
    IceRestartPhase, RtcEvent, RtcIceCandidate, RtcRole, RtcSessionConfig, RtcSessionDescription,
    SdpType, DEFAULT_MAX_MESSAGE_CAP, LANE_NAMES, MAX_QUEUED_REMOTE_ICE, MIN_MAX_MESSAGE,
};

#[derive(Debug, Default)]
struct LaneSlot {
    channel_id: Option<ChannelId>,
    open: bool,
    paused: bool,
}

/// Output produced by draining [`RtcCore::poll_output`].
pub enum CoreAction {
    /// Outbound UDP datagram to transmit via local socket or TURN relay.
    Transmit(str0m::net::Transmit),
    /// Signaling or lifecycle event to emit to observers.
    Event(RtcEvent),
    /// Binary L0 payload received on one of the 3 validated hublink lanes.
    Data { lane: LaneClass, payload: Bytes },
    /// Lane transitioned from backpressured (`paused`) back below `low_water_mark`.
    LaneWritable(LaneClass),
    /// Next timer instant when [`RtcCore::handle_timeout`] must be called.
    Timeout(Instant),
}

/// Result of attempting to write one payload onto a DataChannel lane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelWriteResult {
    /// Accepted into SCTP send buffer and lane remains below `high_water_mark`.
    Sent,
    /// Accepted into SCTP send buffer, but lane reached `high_water_mark` (pause this lane).
    Backpressured,
    /// SCTP send buffer had insufficient room; payload was NOT written (caller must retry later).
    WouldBlock,
}

/// Sans-IO WebRTC peer state machine shared by standalone `RtcPeer` and
/// in-memory fused `RtcHublinkSession`.
pub struct RtcCore {
    role: RtcRole,
    high_water_mark: usize,
    low_water_mark: usize,
    local_max_message_size: u32,
    max_message_cap: u32,
    failed_grace: Duration,

    rtc: Rtc,
    channels_created: bool,
    pending_offer: Option<SdpPendingOffer>,
    pending_answer: Option<(SdpAnswer, bool)>,
    remote_desc_set: bool,
    remote_max_message_raw: Option<u32>,
    pending_remote_ice: Vec<Candidate>,

    lanes: [LaneSlot; 3],
    open_emitted: bool,
    negotiated_max_message: u32,

    was_connected: bool,
    ice_state: IceConnectionState,
    conn_state: &'static str,
    gathering_state: &'static str,

    restart_gen: u32,
    restarting: bool,

    failed_deadline: Option<Instant>,
    closed: bool,
    close_reason: Option<String>,
    pending_actions: VecDeque<CoreAction>,
}

impl RtcCore {
    pub fn new(cfg: &RtcSessionConfig, now: Instant) -> Self {
        let (hwm, lwm) = cfg.normalized_watermarks();
        let max_cap = cfg.normalized_max_message_cap();
        let local_max = cfg.max_message_size.unwrap_or(DEFAULT_MAX_MESSAGE_CAP);
        let failed_grace = cfg.normalized_failed_grace();

        // Association-wide SCTP buffer budget: >= 3 * HWM + 512 KiB so saturating
        // `bulk` up to its per-lane HWM never starves `control` or `events`.
        let sctp_buf = hwm
            .saturating_mul(3)
            .saturating_add(512 * 1024)
            .max(4 * 1024 * 1024);

        let rtc = Rtc::builder()
            .set_crypto_provider(pure_rust_crypto_provider())
            .set_sctp_max_message_size(local_max)
            .set_sctp_max_buffered_amount(sctp_buf)
            .build(now);

        Self {
            role: cfg.role,
            high_water_mark: hwm,
            low_water_mark: lwm,
            local_max_message_size: local_max,
            max_message_cap: max_cap,
            failed_grace,
            rtc,
            channels_created: false,
            pending_offer: None,
            pending_answer: None,
            remote_desc_set: false,
            remote_max_message_raw: None,
            pending_remote_ice: Vec::new(),
            lanes: [
                LaneSlot::default(),
                LaneSlot::default(),
                LaneSlot::default(),
            ],
            open_emitted: false,
            negotiated_max_message: 0,
            was_connected: false,
            ice_state: IceConnectionState::New,
            conn_state: "new",
            gathering_state: "new",
            restart_gen: 0,
            restarting: false,
            failed_deadline: None,
            closed: false,
            close_reason: None,
            pending_actions: VecDeque::new(),
        }
    }

    pub fn role(&self) -> RtcRole {
        self.role
    }

    pub fn is_open(&self) -> bool {
        self.open_emitted && !self.closed
    }

    /// Whether [`Self::poll_action`] has something to do before it waits.
    pub fn has_pending_actions(&self) -> bool {
        !self.pending_actions.is_empty()
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn negotiated_max_message(&self) -> u32 {
        self.negotiated_max_message
    }

    pub fn local_ice_ufrag(&mut self) -> String {
        self.rtc.direct_api().local_ice_credentials().ufrag
    }

    pub fn lane_writable(&self, lane: LaneClass) -> bool {
        if self.closed {
            return false;
        }
        let slot = &self.lanes[lane.index()];
        slot.open && !slot.paused
    }

    pub fn lane_buffered_amount(&mut self, lane: LaneClass) -> usize {
        let Some(cid) = self.lanes[lane.index()].channel_id else {
            return 0;
        };
        self.rtc
            .channel(cid)
            .map_or(0, |mut ch| ch.buffered_amount())
    }

    pub fn lane_channel_config(&mut self, lane: LaneClass) -> Option<ChannelConfig> {
        let cid = self.lanes[lane.index()].channel_id?;
        self.rtc.channel(cid).and_then(|ch| ch.config().cloned())
    }

    /// Registers a local ICE candidate (host, srflx, or relayed) with `str0m`
    /// and queues an `RtcEvent::IceCandidate` for trickle-ICE peers.
    pub fn add_local_candidate(&mut self, cand: Candidate) {
        if self.closed {
            return;
        }
        let sdp_str = cand.to_sdp_string();
        let ufrag = self.local_ice_ufrag();
        if self.rtc.add_local_candidate(cand).is_some() {
            if self.gathering_state == "new" {
                self.gathering_state = "gathering";
            }
            self.pending_actions
                .push_back(CoreAction::Event(RtcEvent::IceCandidate {
                    candidate: sdp_str,
                    sdp_mid: Some("0".to_string()),
                    sdp_mline_index: Some(0),
                    username_fragment: Some(ufrag),
                }));
        }
    }

    /// Marks gathering complete (emits empty end-of-candidates event).
    pub fn mark_gathering_complete(&mut self) {
        if self.closed {
            return;
        }
        self.gathering_state = "complete";
        self.emit_state();
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::IceCandidate {
                candidate: String::new(),
                sdp_mid: None,
                sdp_mline_index: None,
                username_fragment: None,
            }));
    }

    /// Creates a local SDP offer (initial offer with the 3 ordered reliable
    /// hublink DataChannels, or an in-place ICE restart offer).
    pub fn create_offer(&mut self, ice_restart: bool) -> Result<RtcSessionDescription, RtcError> {
        if self.closed {
            return Err(RtcError::SessionClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }

        if ice_restart {
            self.restart_gen += 1;
            let gen = self.restart_gen;
            self.restarting = true;
            self.pending_actions
                .push_back(CoreAction::Event(RtcEvent::IceRestart {
                    phase: IceRestartPhase::Started,
                    generation: gen,
                    message: None,
                }));

            let mut api = self.rtc.sdp_api();
            api.ice_restart(true);
            let Some((offer, pending)) = api.apply() else {
                self.fail_restart("no pending ICE restart offer produced");
                return Err(RtcError::IceRestartFailed(
                    "failed to produce ICE restart offer".into(),
                ));
            };
            self.pending_offer = Some(pending);
            let sdp = offer.to_sdp_string();
            let desc = RtcSessionDescription {
                sdp_type: SdpType::Offer,
                sdp: sdp.clone(),
                ice_restart: true,
            };
            self.pending_actions
                .push_back(CoreAction::Event(RtcEvent::Sdp {
                    sdp_type: SdpType::Offer,
                    sdp,
                    ice_restart: true,
                }));
            return Ok(desc);
        }

        if self.role != RtcRole::Offerer {
            return Err(RtcError::OfferFailed(
                "initial createOffer requires offerer role".into(),
            ));
        }

        let mut api = self.rtc.sdp_api();
        if !self.channels_created {
            for label in LANE_NAMES {
                api.add_channel_with_config(ChannelConfig {
                    label: label.to_string(),
                    ordered: true,
                    reliability: Reliability::Reliable,
                    negotiated: None,
                    protocol: String::new(),
                });
            }
            self.channels_created = true;
        }
        let Some((offer, pending)) = api.apply() else {
            return Err(RtcError::OfferFailed(
                "failed to generate initial SDP offer".into(),
            ));
        };
        self.pending_offer = Some(pending);
        let sdp = offer.to_sdp_string();
        let desc = RtcSessionDescription {
            sdp_type: SdpType::Offer,
            sdp: sdp.clone(),
            ice_restart: false,
        };
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::Sdp {
                sdp_type: SdpType::Offer,
                sdp,
                ice_restart: false,
            }));
        Ok(desc)
    }

    /// Returns the SDP answer produced by the preceding `set_remote_description(Offer)`.
    pub fn create_answer(&mut self) -> Result<RtcSessionDescription, RtcError> {
        if self.closed {
            return Err(RtcError::SessionClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }
        let Some((answer, is_restart)) = self.pending_answer.take() else {
            return Err(RtcError::AnswerFailed(
                "createAnswer called before setRemoteDescription(offer)".into(),
            ));
        };
        let sdp = answer.to_sdp_string();
        let desc = RtcSessionDescription {
            sdp_type: SdpType::Answer,
            sdp: sdp.clone(),
            ice_restart: is_restart,
        };
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::Sdp {
                sdp_type: SdpType::Answer,
                sdp,
                ice_restart: is_restart,
            }));
        Ok(desc)
    }

    /// Applies a remote SDP offer or answer and flushes any queued remote ICE candidates.
    pub fn set_remote_description(&mut self, desc: RtcSessionDescription) -> Result<(), RtcError> {
        if self.closed {
            return Err(RtcError::SessionClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }

        // Capture remote SDP `a=max-message-size` if present.
        if let Some(raw_max) = parse_sdp_max_message_size(&desc.sdp) {
            self.remote_max_message_raw = Some(raw_max);
        }

        match desc.sdp_type {
            SdpType::Offer => {
                let remote_restart = self.open_emitted && !self.restarting;
                if remote_restart {
                    self.restart_gen += 1;
                    self.restarting = true;
                    let gen = self.restart_gen;
                    self.pending_actions
                        .push_back(CoreAction::Event(RtcEvent::IceRestart {
                            phase: IceRestartPhase::Started,
                            generation: gen,
                            message: None,
                        }));
                }

                let offer = SdpOffer::from_sdp_string(&desc.sdp).map_err(|e| {
                    if remote_restart {
                        self.fail_restart(&e.to_string());
                    }
                    RtcError::RemoteDescFailed(format!("invalid SDP offer: {e}"))
                })?;

                let answer = self.rtc.sdp_api().accept_offer(offer).map_err(|e| {
                    if remote_restart {
                        self.fail_restart(&e.to_string());
                    }
                    RtcError::RemoteDescFailed(format!("accept offer failed: {e}"))
                })?;

                self.pending_answer = Some((answer, remote_restart || self.restarting));
            }
            SdpType::Answer => {
                let Some(pending) = self.pending_offer.take() else {
                    return Err(RtcError::RemoteDescFailed(
                        "setRemoteDescription(answer) without pending offer".into(),
                    ));
                };
                let answer = SdpAnswer::from_sdp_string(&desc.sdp).map_err(|e| {
                    if self.restarting {
                        self.fail_restart(&e.to_string());
                    }
                    RtcError::RemoteDescFailed(format!("invalid SDP answer: {e}"))
                })?;
                self.rtc
                    .sdp_api()
                    .accept_answer(pending, answer)
                    .map_err(|e| {
                        if self.restarting {
                            self.fail_restart(&e.to_string());
                        }
                        RtcError::RemoteDescFailed(format!("accept answer failed: {e}"))
                    })?;
            }
        }

        self.remote_desc_set = true;
        let queued = std::mem::take(&mut self.pending_remote_ice);
        for cand in queued {
            self.rtc.add_remote_candidate(cand);
        }
        // `str0m` schedules no connectivity check before its first input. Waiting
        // for a packet of the peer would leave both sides silent behind NATs.
        self.handle_timeout(Instant::now());
        Ok(())
    }

    /// Adds a remote ICE candidate (buffering up to 128 candidates before
    /// `set_remote_description`).
    pub fn add_ice_candidate(&mut self, cand: RtcIceCandidate) -> Result<(), RtcError> {
        if self.closed {
            return Err(RtcError::SessionClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }
        let raw = cand.candidate.trim();
        if raw.is_empty() {
            return Ok(());
        }
        let normalized = raw.strip_prefix("a=").unwrap_or(raw);
        let parsed = Candidate::from_sdp_string(normalized)
            .map_err(|e| RtcError::IceCandidateFailed(format!("invalid ICE candidate: {e}")))?;

        if !self.remote_desc_set {
            if self.pending_remote_ice.len() >= MAX_QUEUED_REMOTE_ICE {
                return Err(RtcError::IceCandidateFailed(
                    "remote ICE candidate queue full".into(),
                ));
            }
            self.pending_remote_ice.push(parsed);
            return Ok(());
        }

        self.rtc.add_remote_candidate(parsed);
        Ok(())
    }

    /// Feeds an incoming UDP datagram into `str0m`.
    pub fn handle_receive(&mut self, now: Instant, recv: str0m::net::Receive<'_>) {
        if self.closed {
            return;
        }
        let input = Input::Receive(now, recv);
        if self.rtc.accepts(&input) {
            if let Err(e) = self.rtc.handle_input(input) {
                self.emit_error("protocol_error", format!("rtc input error: {e}"), None);
            }
        }
    }

    /// Advances `str0m` timers and checks the `failed` grace deadline.
    pub fn handle_timeout(&mut self, now: Instant) {
        if self.closed {
            return;
        }
        if let Some(deadline) = self.failed_deadline {
            if now >= deadline {
                self.failed_deadline = None;
                self.close("peer_connection_failed");
                return;
            }
        }
        if let Err(e) = self.rtc.handle_input(Input::Timeout(now)) {
            self.emit_error("protocol_error", format!("rtc timeout error: {e}"), None);
        }
    }

    /// Drives the connection-state transition logic (used both internally on
    /// `str0m` ICE transitions and directly by deterministic unit tests).
    pub fn handle_connection_state(&mut self, state: &'static str, now: Instant) {
        if self.closed {
            return;
        }
        self.conn_state = state;
        self.emit_state();
        match state {
            "closed" => self.close("peer_connection_closed"),
            "failed" => {
                if self.failed_deadline.is_none() {
                    self.failed_deadline = Some(now + self.failed_grace);
                }
            }
            "connected" => {
                self.failed_deadline = None;
            }
            _ => {}
        }
    }

    /// Writes a single binary payload onto one of the 3 open DataChannel lanes.
    /// Returns `WouldBlock` without mutating SCTP if buffer space is exhausted,
    /// or `Backpressured` when the lane reaches `high_water_mark`.
    pub fn try_send_lane(
        &mut self,
        lane: LaneClass,
        payload: &[u8],
    ) -> Result<ChannelWriteResult, RtcError> {
        if self.closed {
            return Err(RtcError::SessionClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }
        if self.negotiated_max_message > 0 && payload.len() > self.negotiated_max_message as usize {
            return Err(RtcError::MessageTooLarge {
                len: payload.len(),
                max: self.negotiated_max_message,
            });
        }
        let idx = lane.index();
        let Some(cid) = self.lanes[idx].channel_id else {
            return Err(RtcError::LaneNotOpen(lane.as_str()));
        };
        if !self.lanes[idx].open {
            return Err(RtcError::LaneNotOpen(lane.as_str()));
        }

        let Some(mut ch) = self.rtc.channel(cid) else {
            return Err(RtcError::LaneNotOpen(lane.as_str()));
        };

        // Respect per-lane high-water mark before accepting additional messages.
        if ch.buffered_amount() >= self.high_water_mark {
            self.lanes[idx].paused = true;
            return Ok(ChannelWriteResult::WouldBlock);
        }

        match ch.write(true, payload) {
            Ok(true) => {
                let buffered = ch.buffered_amount();
                if buffered >= self.high_water_mark {
                    self.lanes[idx].paused = true;
                    Ok(ChannelWriteResult::Backpressured)
                } else {
                    Ok(ChannelWriteResult::Sent)
                }
            }
            Ok(false) => {
                self.lanes[idx].paused = true;
                Ok(ChannelWriteResult::WouldBlock)
            }
            Err(e) => Err(RtcError::SendFailed(format!(
                "send on lane {}: {e}",
                lane.as_str()
            ))),
        }
    }

    /// Re-checks paused lanes' `buffered_amount` and emits `LaneWritable` if
    /// drained below `low_water_mark`.
    pub fn check_lane_drain(&mut self) {
        if self.closed {
            return;
        }
        for lane in LaneClass::ALL {
            let idx = lane.index();
            if self.lanes[idx].paused && self.lanes[idx].open {
                if let Some(cid) = self.lanes[idx].channel_id {
                    let amt = self
                        .rtc
                        .channel(cid)
                        .map_or(0, |mut ch| ch.buffered_amount());
                    if amt <= self.low_water_mark {
                        self.lanes[idx].paused = false;
                        self.pending_actions
                            .push_back(CoreAction::LaneWritable(lane));
                    }
                }
            }
        }
    }

    /// Polls the next action (`Transmit`, `Event`, `Data`, `LaneWritable`, or `Timeout`).
    pub fn poll_action(&mut self, now: Instant) -> CoreAction {
        if let Some(action) = self.pending_actions.pop_front() {
            return action;
        }
        if self.closed {
            return CoreAction::Timeout(now + Duration::from_secs(3600));
        }

        loop {
            match self.rtc.poll_output() {
                Ok(Output::Transmit(t)) => return CoreAction::Transmit(t),
                Ok(Output::Timeout(mut t)) => {
                    if let Some(fd) = self.failed_deadline {
                        if fd < t {
                            t = fd;
                        }
                    }
                    return CoreAction::Timeout(t);
                }
                Ok(Output::Event(ev)) => {
                    self.handle_str0m_event(ev, now);
                    if let Some(action) = self.pending_actions.pop_front() {
                        return action;
                    }
                }
                Err(e) => {
                    self.emit_error("protocol_error", format!("rtc poll error: {e}"), None);
                    self.close("rtc_poll_error");
                    if let Some(action) = self.pending_actions.pop_front() {
                        return action;
                    }
                    return CoreAction::Timeout(now + Duration::from_secs(3600));
                }
            }
        }
    }

    /// Closes the peer connection and queues `RtcEvent::Closed` exactly once.
    pub fn close(&mut self, reason: &str) {
        if self.closed {
            return;
        }
        let reason_str = if reason.is_empty() {
            "closed".to_string()
        } else {
            reason.to_string()
        };
        self.closed = true;
        self.close_reason = Some(reason_str.clone());
        self.failed_deadline = None;
        self.pending_remote_ice.clear();
        self.pending_offer = None;
        self.pending_answer = None;
        for slot in &mut self.lanes {
            slot.open = false;
        }
        let _ = self.rtc.close();
        // Drain any immediately ready close/reset packets (SCTP RE-CONFIG,
        // SCTP SHUTDOWN, DTLS close_notify) so the remote peer receives them
        // cleanly before our UDP sockets shut down.
        for _ in 0..32 {
            match self.rtc.poll_output() {
                Ok(Output::Transmit(t)) => {
                    self.pending_actions.push_back(CoreAction::Transmit(t));
                }
                Ok(Output::Event(_)) => {}
                Ok(Output::Timeout(_)) | Err(_) => break,
            }
        }
        self.rtc.disconnect();
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::Closed { reason: reason_str }));
    }

    /// Closes a specific DataChannel by lane (used by tests to verify
    /// closing any single channel closes the session).
    pub fn close_lane_channel(&mut self, lane: LaneClass) {
        if let Some(cid) = self.lanes[lane.index()].channel_id {
            self.rtc.direct_api().close_data_channel(cid);
        }
    }

    /// Creates an arbitrary extra DataChannel (test helper for verifying
    /// answerer rejection of unknown or unordered/partial-reliability channels).
    pub fn open_custom_channel(&mut self, config: ChannelConfig) -> ChannelId {
        self.rtc.direct_api().create_data_channel(config)
    }

    fn handle_str0m_event(&mut self, ev: Event, now: Instant) {
        match ev {
            Event::Connected => {
                self.was_connected = true;
                self.conn_state = "connected";
                self.failed_deadline = None;
                self.emit_state();
            }
            Event::IceConnectionStateChange(state) => {
                self.ice_state = state;
                match state {
                    IceConnectionState::Connected | IceConnectionState::Completed => {
                        self.was_connected = true;
                        self.conn_state = "connected";
                        self.failed_deadline = None;
                        self.emit_state();
                        if self.restarting {
                            self.restarting = false;
                            let gen = self.restart_gen;
                            self.pending_actions.push_back(CoreAction::Event(
                                RtcEvent::IceRestart {
                                    phase: IceRestartPhase::Completed,
                                    generation: gen,
                                    message: None,
                                },
                            ));
                        }
                    }
                    IceConnectionState::Disconnected => {
                        // In `str0m`, `Disconnected` represents loss of all viable ICE pairs.
                        // Map to `failed` and arm the 15s failed grace timer so an ICE restart
                        // can still recover the session before closing.
                        if self.was_connected || self.restarting {
                            self.conn_state = "failed";
                            if self.failed_deadline.is_none() {
                                self.failed_deadline = Some(now + self.failed_grace);
                            }
                        } else {
                            self.conn_state = "disconnected";
                        }
                        self.emit_state();
                        if self.restarting {
                            self.restarting = false;
                            let gen = self.restart_gen;
                            self.pending_actions.push_back(CoreAction::Event(
                                RtcEvent::IceRestart {
                                    phase: IceRestartPhase::Failed,
                                    generation: gen,
                                    message: Some("ice connection failed during restart".into()),
                                },
                            ));
                        }
                    }
                    IceConnectionState::Checking => {
                        if !self.was_connected {
                            self.conn_state = "connecting";
                        }
                        self.emit_state();
                    }
                    IceConnectionState::New => {
                        self.emit_state();
                    }
                }
            }
            Event::ChannelOpen(cid, label) => {
                self.handle_channel_open(cid, &label);
            }
            Event::ChannelData(data) => {
                if let Some(lane) = self.lane_for_channel(data.id) {
                    self.pending_actions.push_back(CoreAction::Data {
                        lane,
                        payload: Bytes::from(data.data),
                    });
                }
            }
            Event::ChannelClose(cid) => {
                if let Some(lane) = self.lane_for_channel(cid) {
                    self.lanes[lane.index()].open = false;
                    // Flush any SCTP stream-reset RE-CONFIG packets before closing
                    // the DTLS association so the peer also observes ChannelClose.
                    for _ in 0..16 {
                        match self.rtc.poll_output() {
                            Ok(Output::Transmit(t)) => {
                                self.pending_actions.push_back(CoreAction::Transmit(t));
                            }
                            Ok(Output::Timeout(_)) | Err(_) => break,
                            Ok(Output::Event(_)) => {}
                        }
                    }
                    self.close(&format!("datachannel_closed:{}", lane.as_str()));
                }
            }
            Event::Closed => {
                self.close("peer_connection_closed");
            }
            Event::ChannelBufferedAmountLow(cid) => {
                if let Some(lane) = self.lane_for_channel(cid) {
                    let idx = lane.index();
                    let amt = self
                        .rtc
                        .channel(cid)
                        .map_or(0, |mut ch| ch.buffered_amount());
                    if self.lanes[idx].paused && amt <= self.low_water_mark {
                        self.lanes[idx].paused = false;
                        self.pending_actions
                            .push_back(CoreAction::LaneWritable(lane));
                    }
                }
            }
            _ => {}
        }
    }

    fn handle_channel_open(&mut self, cid: ChannelId, label: &str) {
        let Some(lane) = LaneClass::from_label(label) else {
            // Reject unknown DataChannel labels immediately without disturbing valid lanes.
            self.rtc.direct_api().close_data_channel(cid);
            return;
        };

        // Validate reliability contract: every hublink DataChannel MUST be ordered & reliable.
        // Fail closed when channel metadata is absent.
        let valid_cfg = self
            .rtc
            .channel(cid)
            .and_then(|ch| {
                ch.config()
                    .map(|cfg| cfg.ordered && cfg.reliability == Reliability::Reliable)
            })
            .unwrap_or(false);
        if !valid_cfg {
            self.rtc.direct_api().close_data_channel(cid);
            self.emit_error(
                "invalid_channel_config",
                format!("lane {label:?} must be ordered and reliable"),
                None,
            );
            return;
        }

        let idx = lane.index();
        if let Some(existing) = self.lanes[idx].channel_id {
            if existing != cid {
                // Reject duplicate channel for an already-bound lane.
                self.rtc.direct_api().close_data_channel(cid);
                return;
            }
        }

        self.lanes[idx].channel_id = Some(cid);
        self.lanes[idx].open = true;
        if let Some(mut ch) = self.rtc.channel(cid) {
            ch.set_buffered_amount_low_threshold(self.low_water_mark);
        }

        self.check_open_ready();
    }

    fn check_open_ready(&mut self) {
        if self.open_emitted || self.closed {
            return;
        }
        if !self.lanes.iter().all(|s| s.open) {
            return;
        }

        match self.negotiate_max_message() {
            Ok(max_msg) => {
                self.open_emitted = true;
                self.negotiated_max_message = max_msg;
                self.pending_actions
                    .push_back(CoreAction::Event(RtcEvent::Open {
                        max_message: max_msg,
                        lanes: LANE_NAMES.iter().map(|s| (*s).to_string()).collect(),
                    }));
            }
            Err(err) => {
                self.emit_error("max_message_too_small", err.to_string(), None);
                self.close("max_message_too_small");
            }
        }
    }

    fn negotiate_max_message(&self) -> Result<u32, RtcError> {
        let cap = self.max_message_cap;
        // RFC 8841: omitted defaults to 65536; 0 means unlimited -> clamp to cap.
        let remote_eff = match self.remote_max_message_raw {
            None => MIN_MAX_MESSAGE,
            Some(0) => cap,
            Some(v) => v.min(cap),
        };
        let local_eff = if self.local_max_message_size == 0 {
            cap
        } else {
            self.local_max_message_size.min(cap)
        };
        let effective = remote_eff.min(local_eff);
        if effective < MIN_MAX_MESSAGE {
            return Err(RtcError::MaxMessageTooSmall {
                got: effective,
                min: MIN_MAX_MESSAGE,
            });
        }
        Ok(effective)
    }

    fn lane_for_channel(&self, cid: ChannelId) -> Option<LaneClass> {
        LaneClass::ALL
            .into_iter()
            .find(|&lane| self.lanes[lane.index()].channel_id == Some(cid))
    }

    fn fail_restart(&mut self, msg: &str) {
        let gen = self.restart_gen;
        self.restarting = false;
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::IceRestart {
                phase: IceRestartPhase::Failed,
                generation: gen,
                message: Some(msg.to_string()),
            }));
    }

    fn emit_state(&mut self) {
        let ice_str = match self.ice_state {
            IceConnectionState::New => "new",
            IceConnectionState::Checking => "checking",
            IceConnectionState::Connected => "connected",
            IceConnectionState::Completed => "completed",
            IceConnectionState::Disconnected => "disconnected",
        };
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::State {
                connection_state: self.conn_state.to_string(),
                ice_connection_state: ice_str.to_string(),
                ice_gathering_state: self.gathering_state.to_string(),
            }));
    }

    /// Tells observers of a problem that does not end the session.
    pub fn report_error(&mut self, code: &str, message: String) {
        self.emit_error(code, message, None);
    }

    fn emit_error(&mut self, code: &str, message: String, op_ref: Option<&str>) {
        self.pending_actions
            .push_back(CoreAction::Event(RtcEvent::Error {
                code: code.to_string(),
                message,
                op_ref: op_ref.map(String::from),
            }));
    }
}

/// Parses `a=max-message-size:<N>` from the `m=application` section of an SDP string.
pub fn parse_sdp_max_message_size(sdp: &str) -> Option<u32> {
    let mut in_app = false;
    for raw_line in sdp.lines() {
        let line = raw_line.trim();
        if line.starts_with("m=") {
            in_app = line.starts_with("m=application ");
            continue;
        }
        if in_app {
            if let Some(rest) = line.strip_prefix("a=max-message-size:") {
                let parsed: u64 = rest.trim().parse().ok()?;
                return Some(u32::try_from(parsed).unwrap_or(u32::MAX));
            }
        }
    }
    None
}
