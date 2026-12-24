//! Signaling commands, events, configuration, and constants for `net-rtc`.

use std::time::Duration;

use serde::{Deserialize, Serialize};

/// Minimum SCTP `maxMessageSize` required by hublink L0 (64 KiB).
pub const MIN_MAX_MESSAGE: u32 = 65_536;

/// Default upper cap on reported SCTP `maxMessageSize` (256 KiB).
pub const DEFAULT_MAX_MESSAGE_CAP: u32 = 262_144;

/// Absolute upper cap on `maxMessageCap` (1 MiB).
pub const MAX_MESSAGE_CAP_LIMIT: u32 = 1 << 20;

/// Default per-lane SCTP outbound backpressure high-water mark (1 MiB).
pub const DEFAULT_HIGH_WATER_MARK: usize = 1 << 20;

/// Default per-lane SCTP outbound backpressure low-water mark (256 KiB).
pub const DEFAULT_LOW_WATER_MARK: usize = 256 << 10;

/// Maximum remote ICE candidates buffered prior to `setRemoteDescription`.
pub const MAX_QUEUED_REMOTE_ICE: usize = 128;

/// Default grace period a connection may stay `failed` before closing so the
/// peer has time to perform an in-place ICE restart (15 seconds).
pub const DEFAULT_FAILED_GRACE: Duration = Duration::from_secs(15);

/// Canonical DataChannel labels for the 3 hublink lanes.
pub const LANE_NAMES: [&str; 3] = ["control", "events", "bulk"];

/// Role of this peer in WebRTC SDP offer/answer negotiation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RtcRole {
    Offerer,
    Answerer,
}

/// SDP session description type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SdpType {
    Offer,
    Answer,
}

impl SdpType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Offer => "offer",
            Self::Answer => "answer",
        }
    }
}

/// ICE/STUN/TURN server specification matching `RTCIceServer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RtcIceServer {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

/// Configuration for a WebRTC L0 / fused hublink peer session.
#[derive(Debug, Clone)]
pub struct RtcSessionConfig {
    pub role: RtcRole,
    pub ice_servers: Vec<RtcIceServer>,
    pub high_water_mark: usize,
    pub low_water_mark: usize,
    /// Optional local SCTP `a=max-message-size` override (`None` -> `DEFAULT_MAX_MESSAGE_CAP`).
    pub max_message_size: Option<u32>,
    /// Upper cap on negotiated/reported `maxMessage` (default `262144`).
    pub max_message_cap: u32,
    /// Include loopback (`127.0.0.1`) host ICE candidates for local/test runs.
    pub include_loopback: bool,
    /// Grace duration before closing a connection that remains `failed`.
    pub failed_grace: Duration,
}

impl RtcSessionConfig {
    pub fn new(role: RtcRole) -> Self {
        Self {
            role,
            ice_servers: Vec::new(),
            high_water_mark: DEFAULT_HIGH_WATER_MARK,
            low_water_mark: DEFAULT_LOW_WATER_MARK,
            max_message_size: None,
            max_message_cap: DEFAULT_MAX_MESSAGE_CAP,
            include_loopback: false,
            failed_grace: DEFAULT_FAILED_GRACE,
        }
    }

    pub(crate) fn normalized_watermarks(&self) -> (usize, usize) {
        let hwm = if self.high_water_mark == 0 {
            DEFAULT_HIGH_WATER_MARK
        } else {
            self.high_water_mark
        };
        let mut lwm = if self.low_water_mark == 0 {
            (hwm / 4).max(1)
        } else {
            self.low_water_mark
        };
        if lwm >= hwm {
            lwm = hwm.saturating_sub(1);
        }
        (hwm, lwm)
    }

    pub(crate) fn normalized_max_message_cap(&self) -> u32 {
        let cap = if self.max_message_cap == 0 {
            DEFAULT_MAX_MESSAGE_CAP
        } else {
            self.max_message_cap
        };
        cap.min(MAX_MESSAGE_CAP_LIMIT)
    }

    pub(crate) fn normalized_failed_grace(&self) -> Duration {
        if self.failed_grace.is_zero() {
            DEFAULT_FAILED_GRACE
        } else {
            self.failed_grace
        }
    }
}

/// SDP offer or answer exchanged over signaling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcSessionDescription {
    #[serde(rename = "type")]
    pub sdp_type: SdpType,
    pub sdp: String,
    #[serde(default)]
    pub ice_restart: bool,
}

/// Trickle ICE candidate exchanged over signaling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcIceCandidate {
    pub candidate: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sdp_mid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sdp_mline_index: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username_fragment: Option<String>,
}

/// Information reported once all 3 ordered reliable DataChannels open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcOpenInfo {
    pub max_message: u32,
    pub lanes: Vec<String>,
}

/// Connection/ICE state snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RtcStateInfo {
    pub connection_state: String,
    pub ice_connection_state: String,
    pub ice_gathering_state: String,
}

/// Lifecycle phase of an in-place ICE restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IceRestartPhase {
    Started,
    Completed,
    Failed,
}

/// Signaling commands accepted by a WebRTC session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum RtcCommand {
    #[serde(rename_all = "camelCase")]
    Init {
        role: RtcRole,
        #[serde(default)]
        ice_servers: Vec<RtcIceServer>,
        #[serde(default)]
        high_water_mark: Option<usize>,
        #[serde(default)]
        low_water_mark: Option<usize>,
        #[serde(default)]
        max_message_size: Option<u32>,
        #[serde(default)]
        max_message_cap: Option<u32>,
        #[serde(default)]
        include_loopback: bool,
    },
    #[serde(rename_all = "camelCase")]
    CreateOffer {
        #[serde(default)]
        ice_restart: bool,
    },
    CreateAnswer,
    #[serde(rename_all = "camelCase")]
    SetRemoteDescription {
        #[serde(rename = "type")]
        sdp_type: SdpType,
        sdp: String,
    },
    #[serde(rename_all = "camelCase")]
    AddIceCandidate {
        candidate: String,
        #[serde(default)]
        sdp_mid: Option<String>,
        #[serde(default)]
        sdp_mline_index: Option<u16>,
        #[serde(default)]
        username_fragment: Option<String>,
    },
    IceRestart,
    Close {
        #[serde(default)]
        reason: Option<String>,
    },
}

/// Signaling events emitted by a WebRTC session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum RtcEvent {
    #[serde(rename_all = "camelCase")]
    Sdp {
        #[serde(rename = "type")]
        sdp_type: SdpType,
        sdp: String,
        #[serde(default)]
        ice_restart: bool,
    },
    #[serde(rename_all = "camelCase")]
    IceCandidate {
        candidate: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mid: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sdp_mline_index: Option<u16>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        username_fragment: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    State {
        connection_state: String,
        ice_connection_state: String,
        ice_gathering_state: String,
    },
    #[serde(rename_all = "camelCase")]
    Open {
        max_message: u32,
        lanes: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    IceRestart {
        phase: IceRestartPhase,
        generation: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Closed {
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        code: String,
        message: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        op_ref: Option<String>,
    },
}
