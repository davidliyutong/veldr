use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use napi::bindgen_prelude::{Buffer, Uint8Array};
use napi::Result;
use napi_derive::napi;
use net_hublink::{
    x25519_public_from_private, ClientSessionOptions, DeviceLookupResult, Hello, HublinkSession,
    Role, ServerSessionOptions, X25519KeyPair, DEFAULT_HANDSHAKE_TIMEOUT,
    DEFAULT_REJECT_CLOSE_DELAY, DH_LEN,
};
use net_rtc::{
    IceRestartPhase, LanePacket, RtcError, RtcEvent, RtcHublinkSession, RtcIceCandidate,
    RtcIceServer, RtcPeer, RtcPeerControl, RtcRole, RtcSessionConfig, RtcSessionDescription,
    RtcSignalingHandle, SdpType, DEFAULT_FAILED_GRACE,
};
use tokio::sync::{mpsc, oneshot};

use crate::error::{coded_error, rtc_error};
use crate::hublink::{
    build_mux_options, parse_lane_class, NativeHello, NativeHublinkSession, NativeMuxOptions,
};

#[napi(object)]
#[derive(Clone)]
pub struct NativeRtcIceServer {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeRtcSessionConfig {
    /// `"offerer" | "answerer"`
    pub role: String,
    pub ice_servers: Option<Vec<NativeRtcIceServer>>,
    pub high_water_mark: Option<u32>,
    pub low_water_mark: Option<u32>,
    pub max_message_size: Option<u32>,
    pub max_message_cap: Option<u32>,
    pub include_loopback: Option<bool>,
    pub failed_grace_ms: Option<u32>,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeRtcSessionDescription {
    /// `"offer" | "answer"`
    #[napi(js_name = "type")]
    pub sdp_type: String,
    pub sdp: String,
    pub ice_restart: Option<bool>,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeRtcIceCandidate {
    pub candidate: String,
    pub sdp_mid: Option<String>,
    #[napi(js_name = "sdpMLineIndex")]
    pub sdp_mline_index: Option<u32>,
    pub username_fragment: Option<String>,
}

#[napi(object)]
pub struct NativeRtcEvent {
    /// `"sdp" | "iceCandidate" | "state" | "open" | "iceRestart" | "closed" | "error"`
    pub op: String,
    #[napi(js_name = "type")]
    pub sdp_type: Option<String>,
    pub sdp: Option<String>,
    pub ice_restart: Option<bool>,
    pub candidate: Option<String>,
    pub sdp_mid: Option<String>,
    #[napi(js_name = "sdpMLineIndex")]
    pub sdp_mline_index: Option<u32>,
    pub username_fragment: Option<String>,
    pub connection_state: Option<String>,
    pub ice_connection_state: Option<String>,
    pub ice_gathering_state: Option<String>,
    pub max_message: Option<u32>,
    pub lanes: Option<Vec<String>>,
    pub phase: Option<String>,
    pub generation: Option<u32>,
    pub message: Option<String>,
    pub reason: Option<String>,
    pub code: Option<String>,
    pub op_ref: Option<String>,
}

#[napi(object)]
pub struct NativeRtcLanePacket {
    pub lane: String,
    pub payload: Buffer,
}

#[napi(object)]
pub struct NativeFusedClientOptions {
    pub hello: NativeHello,
    pub static_private_key: Uint8Array,
    pub static_public_key: Uint8Array,
    pub server_static_pub_key: Uint8Array,
    pub handshake_timeout_ms: Option<u32>,
    pub mux: Option<NativeMuxOptions>,
}

#[napi(object)]
pub struct NativeFusedServerOptions {
    pub hello: NativeHello,
    pub static_private_key: Uint8Array,
    pub static_public_key: Uint8Array,
    pub handshake_timeout_ms: Option<u32>,
    pub reject_close_delay_ms: Option<u32>,
    pub mux: Option<NativeMuxOptions>,
}

fn to_rtc_config(
    cfg: NativeRtcSessionConfig,
    forced_role: Option<RtcRole>,
) -> Result<RtcSessionConfig> {
    let role = match forced_role {
        Some(r) => r,
        None => match cfg.role.as_str() {
            "offerer" => RtcRole::Offerer,
            "answerer" => RtcRole::Answerer,
            other => {
                return Err(coded_error(
                    "invalid_config",
                    format!("invalid rtc role {other:?}"),
                ));
            }
        },
    };
    let mut out = RtcSessionConfig::new(role);
    if let Some(servers) = cfg.ice_servers {
        out.ice_servers = servers
            .into_iter()
            .map(|s| RtcIceServer {
                urls: s.urls,
                username: s.username,
                credential: s.credential,
            })
            .collect();
    }
    if let Some(hwm) = cfg.high_water_mark {
        out.high_water_mark = hwm as usize;
    }
    if let Some(lwm) = cfg.low_water_mark {
        out.low_water_mark = lwm as usize;
    }
    out.max_message_size = cfg.max_message_size;
    if let Some(cap) = cfg.max_message_cap {
        out.max_message_cap = cap;
    }
    out.include_loopback = cfg.include_loopback.unwrap_or(false);
    out.failed_grace = cfg
        .failed_grace_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_FAILED_GRACE);
    Ok(out)
}

fn to_sdp(desc: NativeRtcSessionDescription) -> Result<RtcSessionDescription> {
    let sdp_type = match desc.sdp_type.as_str() {
        "offer" => SdpType::Offer,
        "answer" => SdpType::Answer,
        other => {
            return Err(coded_error(
                "remote_desc_failed",
                format!("invalid SDP type {other:?}"),
            ));
        }
    };
    Ok(RtcSessionDescription {
        sdp_type,
        sdp: desc.sdp,
        ice_restart: desc.ice_restart.unwrap_or(false),
    })
}

fn from_sdp(desc: RtcSessionDescription) -> NativeRtcSessionDescription {
    NativeRtcSessionDescription {
        sdp_type: desc.sdp_type.as_str().to_string(),
        sdp: desc.sdp,
        ice_restart: if desc.ice_restart { Some(true) } else { None },
    }
}

fn to_ice(cand: NativeRtcIceCandidate) -> RtcIceCandidate {
    RtcIceCandidate {
        candidate: cand.candidate,
        sdp_mid: cand.sdp_mid,
        sdp_mline_index: cand.sdp_mline_index.map(|n| n as u16),
        username_fragment: cand.username_fragment,
    }
}

fn convert_rtc_event(ev: RtcEvent) -> NativeRtcEvent {
    let empty = |op: &str| NativeRtcEvent {
        op: op.to_string(),
        sdp_type: None,
        sdp: None,
        ice_restart: None,
        candidate: None,
        sdp_mid: None,
        sdp_mline_index: None,
        username_fragment: None,
        connection_state: None,
        ice_connection_state: None,
        ice_gathering_state: None,
        max_message: None,
        lanes: None,
        phase: None,
        generation: None,
        message: None,
        reason: None,
        code: None,
        op_ref: None,
    };
    match ev {
        RtcEvent::Sdp {
            sdp_type,
            sdp,
            ice_restart,
        } => {
            let mut e = empty("sdp");
            e.sdp_type = Some(sdp_type.as_str().to_string());
            e.sdp = Some(sdp);
            if ice_restart {
                e.ice_restart = Some(true);
            }
            e
        }
        RtcEvent::IceCandidate {
            candidate,
            sdp_mid,
            sdp_mline_index,
            username_fragment,
        } => {
            let mut e = empty("iceCandidate");
            e.candidate = Some(candidate);
            e.sdp_mid = sdp_mid;
            e.sdp_mline_index = sdp_mline_index.map(u32::from);
            e.username_fragment = username_fragment;
            e
        }
        RtcEvent::State {
            connection_state,
            ice_connection_state,
            ice_gathering_state,
        } => {
            let mut e = empty("state");
            e.connection_state = Some(connection_state);
            e.ice_connection_state = Some(ice_connection_state);
            e.ice_gathering_state = Some(ice_gathering_state);
            e
        }
        RtcEvent::Open { max_message, lanes } => {
            let mut e = empty("open");
            e.max_message = Some(max_message);
            e.lanes = Some(lanes);
            e
        }
        RtcEvent::IceRestart {
            phase,
            generation,
            message,
        } => {
            let mut e = empty("iceRestart");
            e.phase = Some(
                match phase {
                    IceRestartPhase::Started => "started",
                    IceRestartPhase::Completed => "completed",
                    IceRestartPhase::Failed => "failed",
                }
                .to_string(),
            );
            e.generation = Some(generation);
            e.message = message;
            e
        }
        RtcEvent::Closed { reason } => {
            let mut e = empty("closed");
            e.reason = Some(reason);
            e
        }
        RtcEvent::Error {
            code,
            message,
            op_ref,
        } => {
            let mut e = empty("error");
            e.code = Some(code);
            e.message = Some(message);
            e.op_ref = op_ref;
            e
        }
    }
}

fn to_key_32(bytes: &[u8], label: &str) -> Result<[u8; DH_LEN]> {
    bytes.try_into().map_err(|_| {
        coded_error(
            "invalid_config",
            format!("{label} must be {DH_LEN} bytes, got {}", bytes.len()),
        )
    })
}

fn to_keypair(priv_bytes: &[u8], pub_bytes: &[u8]) -> Result<X25519KeyPair> {
    let private_key = to_key_32(priv_bytes, "static_private_key")?;
    let public_key = to_key_32(pub_bytes, "static_public_key")?;
    let derived = x25519_public_from_private(&private_key);
    if derived != public_key {
        return Err(coded_error(
            "invalid_config",
            "static_public_key does not match static_private_key",
        ));
    }
    Ok(X25519KeyPair {
        private_key,
        public_key,
    })
}

// ============================================================================
// Standalone L0 WebRTC Peer (`net-rtc::RtcPeer`)
// ============================================================================

#[napi]
pub struct NativeRtcPeer {
    control: RtcPeerControl,
    events_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<RtcEvent>>>,
    data_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<LanePacket>>>,
}

#[napi]
pub async fn rtc_create_peer(cfg: NativeRtcSessionConfig) -> Result<NativeRtcPeer> {
    let rtc_cfg = to_rtc_config(cfg, None)?;
    let peer = RtcPeer::spawn(rtc_cfg).await.map_err(rtc_error)?;
    let (control, events_rx, data_rx) = peer.split();
    Ok(NativeRtcPeer {
        control,
        events_rx: Arc::new(tokio::sync::Mutex::new(events_rx)),
        data_rx: Arc::new(tokio::sync::Mutex::new(data_rx)),
    })
}

#[napi]
impl NativeRtcPeer {
    #[napi]
    pub async fn create_offer(
        &self,
        ice_restart: Option<bool>,
    ) -> Result<NativeRtcSessionDescription> {
        let desc = self
            .control
            .create_offer(ice_restart.unwrap_or(false))
            .await
            .map_err(rtc_error)?;
        Ok(from_sdp(desc))
    }

    #[napi]
    pub async fn create_answer(&self) -> Result<NativeRtcSessionDescription> {
        let desc = self.control.create_answer().await.map_err(rtc_error)?;
        Ok(from_sdp(desc))
    }

    #[napi]
    pub async fn set_remote_description(&self, desc: NativeRtcSessionDescription) -> Result<()> {
        let d = to_sdp(desc)?;
        self.control
            .set_remote_description(d)
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub async fn add_ice_candidate(&self, cand: NativeRtcIceCandidate) -> Result<()> {
        self.control
            .add_ice_candidate(to_ice(cand))
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub async fn ice_restart(&self) -> Result<NativeRtcSessionDescription> {
        let desc = self.control.ice_restart().await.map_err(rtc_error)?;
        Ok(from_sdp(desc))
    }

    #[napi]
    pub async fn send_lane(&self, lane: String, data: Uint8Array) -> Result<()> {
        let lane_class = parse_lane_class(&lane)?;
        let bytes = Bytes::copy_from_slice(data.as_ref());
        self.control
            .send(lane_class, bytes)
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.control.close(reason.as_deref().unwrap_or("closed"));
    }

    #[napi]
    pub async fn next_event(&self) -> Option<NativeRtcEvent> {
        let mut rx = self.events_rx.lock().await;
        rx.recv().await.map(convert_rtc_event)
    }

    #[napi]
    pub async fn next_data(&self) -> Option<NativeRtcLanePacket> {
        let mut rx = self.data_rx.lock().await;
        rx.recv().await.map(|pkt| NativeRtcLanePacket {
            lane: pkt.lane.as_str().to_string(),
            payload: Buffer::from(pkt.payload.to_vec()),
        })
    }
}

// ============================================================================
// Fused WebRTC + Noise IK + 3-lane L1 Mux (Offerer / Client)
// ============================================================================

type FusedSessionRx = Arc<
    tokio::sync::Mutex<Option<oneshot::Receiver<std::result::Result<HublinkSession, RtcError>>>>,
>;

#[napi]
pub struct NativeFusedRtcClient {
    signaling: RtcSignalingHandle,
    events_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<RtcEvent>>>,
    session_rx: FusedSessionRx,
}

#[napi]
pub async fn rtc_start_fused_client(
    rtc_cfg: NativeRtcSessionConfig,
    client_opts: NativeFusedClientOptions,
) -> Result<NativeFusedRtcClient> {
    let cfg = to_rtc_config(rtc_cfg, Some(RtcRole::Offerer))?;
    let static_kp = to_keypair(
        client_opts.static_private_key.as_ref(),
        client_opts.static_public_key.as_ref(),
    )?;
    let server_pk = to_key_32(
        client_opts.server_static_pub_key.as_ref(),
        "server_static_pub_key",
    )?;
    let mut opts = ClientSessionOptions::new(client_opts.hello.into(), static_kp, server_pk);
    opts.handshake_timeout = client_opts
        .handshake_timeout_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_HANDSHAKE_TIMEOUT);
    if let Some(m) = client_opts.mux {
        opts.mux = Some(build_mux_options(Role::Initiator, false, Some(m)));
    }

    let fused = RtcHublinkSession::start_client(cfg, opts)
        .await
        .map_err(rtc_error)?;

    Ok(NativeFusedRtcClient {
        signaling: fused.signaling,
        events_rx: Arc::new(tokio::sync::Mutex::new(fused.events)),
        session_rx: Arc::new(tokio::sync::Mutex::new(Some(fused.session_rx))),
    })
}

#[napi]
impl NativeFusedRtcClient {
    #[napi]
    pub async fn create_offer(
        &self,
        ice_restart: Option<bool>,
    ) -> Result<NativeRtcSessionDescription> {
        let desc = self
            .signaling
            .create_offer(ice_restart.unwrap_or(false))
            .await
            .map_err(rtc_error)?;
        Ok(from_sdp(desc))
    }

    #[napi]
    pub async fn set_remote_description(&self, desc: NativeRtcSessionDescription) -> Result<()> {
        self.signaling
            .set_remote_description(to_sdp(desc)?)
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub async fn add_ice_candidate(&self, cand: NativeRtcIceCandidate) -> Result<()> {
        self.signaling
            .add_ice_candidate(to_ice(cand))
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub async fn ice_restart(&self) -> Result<NativeRtcSessionDescription> {
        let desc = self.signaling.ice_restart().await.map_err(rtc_error)?;
        Ok(from_sdp(desc))
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.signaling.close(reason.as_deref().unwrap_or("closed"));
    }

    #[napi]
    pub async fn next_event(&self) -> Option<NativeRtcEvent> {
        let mut rx = self.events_rx.lock().await;
        rx.recv().await.map(convert_rtc_event)
    }

    #[napi]
    pub async fn wait_session(&self) -> Result<NativeHublinkSession> {
        let rx = {
            let mut guard = self.session_rx.lock().await;
            guard
                .take()
                .ok_or_else(|| coded_error("already_awaited", "waitSession() already called"))?
        };
        let session = rx
            .await
            .map_err(|_| coded_error("session_closed", "fused rtc session loop terminated"))?
            .map_err(rtc_error)?;
        Ok(NativeHublinkSession::from_session(session))
    }
}

// ============================================================================
// Fused WebRTC + Noise IK + 3-lane L1 Mux (Answerer / Server)
// ============================================================================

type PendingLookup = (
    [u8; DH_LEN],
    Hello,
    oneshot::Sender<std::result::Result<DeviceLookupResult, String>>,
);

#[napi]
pub struct NativeDeviceLookupRequest {
    pubkey: [u8; DH_LEN],
    hello: NativeHello,
    reply: Mutex<Option<oneshot::Sender<std::result::Result<DeviceLookupResult, String>>>>,
}

#[napi]
impl NativeDeviceLookupRequest {
    #[napi(getter)]
    pub fn pubkey(&self) -> Buffer {
        Buffer::from(self.pubkey.to_vec())
    }

    #[napi(getter)]
    pub fn hello(&self) -> NativeHello {
        self.hello.clone()
    }

    #[napi]
    pub fn resolve_ok(&self, device_id: String) {
        if let Some(tx) = self.reply.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(Ok(DeviceLookupResult::Ok { device_id }));
        }
    }

    #[napi]
    pub fn resolve_unknown(&self, allow_pairing: bool) {
        if let Some(tx) = self.reply.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(Ok(DeviceLookupResult::Unknown { allow_pairing }));
        }
    }

    #[napi]
    pub fn resolve_revoked(&self) {
        if let Some(tx) = self.reply.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(Ok(DeviceLookupResult::Revoked));
        }
    }

    #[napi]
    pub fn resolve_drop(&self, reason: String) {
        if let Some(tx) = self.reply.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(Ok(DeviceLookupResult::Drop { reason }));
        }
    }

    #[napi]
    pub fn reject(&self, message: String) {
        if let Some(tx) = self.reply.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = tx.send(Err(message));
        }
    }
}

#[napi]
pub struct NativeFusedRtcServer {
    signaling: RtcSignalingHandle,
    events_rx: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<RtcEvent>>>,
    lookup_rx: Arc<tokio::sync::Mutex<Option<oneshot::Receiver<PendingLookup>>>>,
    session_rx: FusedSessionRx,
}

#[napi]
pub async fn rtc_start_fused_server(
    rtc_cfg: NativeRtcSessionConfig,
    server_opts: NativeFusedServerOptions,
) -> Result<NativeFusedRtcServer> {
    let cfg = to_rtc_config(rtc_cfg, Some(RtcRole::Answerer))?;
    let static_kp = to_keypair(
        server_opts.static_private_key.as_ref(),
        server_opts.static_public_key.as_ref(),
    )?;
    let mut opts = ServerSessionOptions::new(server_opts.hello.into(), static_kp);
    opts.handshake_timeout = server_opts
        .handshake_timeout_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_HANDSHAKE_TIMEOUT);
    opts.reject_close_delay = server_opts
        .reject_close_delay_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_REJECT_CLOSE_DELAY);
    if let Some(m) = server_opts.mux {
        opts.mux = Some(build_mux_options(Role::Responder, false, Some(m)));
    }

    let (lookup_tx, lookup_rx) = oneshot::channel::<PendingLookup>();
    let fused = RtcHublinkSession::start_server(cfg, opts, move |pubkey, hello| async move {
        let (reply_tx, reply_rx) = oneshot::channel();
        if lookup_tx.send((pubkey, hello, reply_tx)).is_err() {
            return Err("device lookup listener dropped".to_string());
        }
        reply_rx
            .await
            .map_err(|_| "device lookup request dropped".to_string())?
    })
    .await
    .map_err(rtc_error)?;

    Ok(NativeFusedRtcServer {
        signaling: fused.signaling,
        events_rx: Arc::new(tokio::sync::Mutex::new(fused.events)),
        lookup_rx: Arc::new(tokio::sync::Mutex::new(Some(lookup_rx))),
        session_rx: Arc::new(tokio::sync::Mutex::new(Some(fused.session_rx))),
    })
}

#[napi]
impl NativeFusedRtcServer {
    #[napi]
    pub async fn create_answer(&self) -> Result<NativeRtcSessionDescription> {
        let desc = self.signaling.create_answer().await.map_err(rtc_error)?;
        Ok(from_sdp(desc))
    }

    #[napi]
    pub async fn set_remote_description(&self, desc: NativeRtcSessionDescription) -> Result<()> {
        self.signaling
            .set_remote_description(to_sdp(desc)?)
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub async fn add_ice_candidate(&self, cand: NativeRtcIceCandidate) -> Result<()> {
        self.signaling
            .add_ice_candidate(to_ice(cand))
            .await
            .map_err(rtc_error)
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.signaling.close(reason.as_deref().unwrap_or("closed"));
    }

    #[napi]
    pub async fn next_event(&self) -> Option<NativeRtcEvent> {
        let mut rx = self.events_rx.lock().await;
        rx.recv().await.map(convert_rtc_event)
    }

    #[napi]
    pub async fn next_device_lookup(&self) -> Option<NativeDeviceLookupRequest> {
        let rx = {
            let mut guard = self.lookup_rx.lock().await;
            guard.take()?
        };
        let (pubkey, hello, reply) = rx.await.ok()?;
        Some(NativeDeviceLookupRequest {
            pubkey,
            hello: hello.into(),
            reply: Mutex::new(Some(reply)),
        })
    }

    #[napi]
    pub async fn wait_session(&self) -> Result<NativeHublinkSession> {
        let rx = {
            let mut guard = self.session_rx.lock().await;
            guard
                .take()
                .ok_or_else(|| coded_error("already_awaited", "waitSession() already called"))?
        };
        let session = rx
            .await
            .map_err(|_| coded_error("session_closed", "fused rtc session loop terminated"))?
            .map_err(rtc_error)?;
        Ok(NativeHublinkSession::from_session(session))
    }
}
