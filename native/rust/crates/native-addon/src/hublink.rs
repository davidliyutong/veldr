use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use napi::bindgen_prelude::{within_runtime_if_available, Buffer, Either, PromiseRaw, Uint8Array};
use napi::{Env, Result};
use napi_derive::napi;
use net_hublink::mux::MuxReceiver;
use net_hublink::{
    accept_server_session, bridge_control_bypass, open_client_session, spawn_byte_stream_transport,
    x25519_public_from_private, ByteStreamFramer, ByteStreamOptions, CancelCode,
    ClientSessionOptions, DeviceLookupResult, Hello, HublinkError, HublinkSession, L0Event,
    L0Sender, L0Transport, LaneClass, Multiplexer, MuxEngine, MuxOptions, MuxStream,
    MuxStreamHandle, OpenStreamOptions, PollOutbound, Role, SendOutcome, ServerSessionOptions,
    SessionMode, StreamEvent, StreamKind, StreamLanes, StreamSendOptions, TransportKind,
    VersionRange, X25519KeyPair, DEFAULT_HANDSHAKE_TIMEOUT, DEFAULT_REJECT_CLOSE_DELAY, DH_LEN,
    FRAME_HEADER_LEN, LENGTH_PREFIX_BYTES, MAX_PENDING_MESSAGES, MAX_WIRE_FRAME, MIN_MAX_MESSAGE,
};
use tokio::sync::{mpsc, oneshot, Notify};
use tokio_util::sync::CancellationToken;

use crate::error::{coded_error, hublink_error};
use crate::splice::{register_splice_handle, unregister_splice_handle, SpliceEndpoint};
use crate::yamux::ChannelBridge;

#[napi(object)]
#[derive(Clone)]
pub struct NativeVersionRange {
    pub min: u32,
    pub max: u32,
}

#[napi(object)]
#[derive(Clone)]
pub struct NativeHello {
    pub proto: NativeVersionRange,
    pub api: NativeVersionRange,
    pub caps: Vec<String>,
    pub build: String,
}

impl From<NativeHello> for Hello {
    fn from(h: NativeHello) -> Self {
        Hello {
            proto: VersionRange {
                min: h.proto.min,
                max: h.proto.max,
            },
            api: VersionRange {
                min: h.api.min,
                max: h.api.max,
            },
            caps: h.caps,
            build: h.build,
        }
    }
}

impl From<Hello> for NativeHello {
    fn from(h: Hello) -> Self {
        NativeHello {
            proto: NativeVersionRange {
                min: h.proto.min,
                max: h.proto.max,
            },
            api: NativeVersionRange {
                min: h.api.min,
                max: h.api.max,
            },
            caps: h.caps,
            build: h.build,
        }
    }
}

#[napi(object)]
#[derive(Clone, Default)]
pub struct NativeMuxOptions {
    pub max_frame_bytes: Option<u32>,
    pub max_message_bytes: Option<u32>,
    pub initial_stream_window: Option<u32>,
    pub bulk_stream_window: Option<u32>,
    pub max_stream_recv_bytes: Option<u32>,
    pub max_session_recv_bytes: Option<u32>,
    pub max_session_reassembly_bytes: Option<u32>,
    pub max_concurrent_streams: Option<u32>,
    pub single_pipe_bulk_burst: Option<u32>,
}

pub(crate) fn build_mux_options(
    role: Role,
    single_pipe: bool,
    opts: Option<NativeMuxOptions>,
) -> MuxOptions {
    let mut out = MuxOptions::new(role, single_pipe);
    if let Some(o) = opts {
        if let Some(v) = o.max_frame_bytes {
            out.max_frame_bytes = v as usize;
        }
        if let Some(v) = o.max_message_bytes {
            out.max_message_bytes = v as usize;
        }
        if let Some(v) = o.initial_stream_window {
            out.initial_stream_window = v as usize;
            if o.bulk_stream_window.is_none() {
                out.bulk_stream_window = v as usize;
            }
        }
        if let Some(v) = o.bulk_stream_window {
            out.bulk_stream_window = v as usize;
        }
        if let Some(v) = o.max_stream_recv_bytes {
            out.max_stream_recv_bytes = v as usize;
        }
        if let Some(v) = o.max_session_recv_bytes {
            out.max_session_recv_bytes = v as usize;
        }
        if let Some(v) = o.max_session_reassembly_bytes {
            out.max_session_reassembly_bytes = v as usize;
        }
        if let Some(v) = o.max_concurrent_streams {
            out.max_concurrent_streams = v as usize;
        }
        if let Some(v) = o.single_pipe_bulk_burst {
            out.single_pipe_bulk_burst = (v as usize).max(1);
        }
    }
    out
}

#[napi(object)]
pub struct NativeLaneCounters {
    pub control: f64,
    pub events: f64,
    pub bulk: f64,
}

#[napi(object)]
pub struct NativeMuxStats {
    pub open_streams: u32,
    pub opening_streams: u32,
    pub session_reassembly_bytes: f64,
    pub session_recv_bytes: f64,
    pub frames_sent: NativeLaneCounters,
    pub frames_recv: NativeLaneCounters,
}

#[napi(object)]
pub struct NativeOpenStreamOptions {
    pub kind: Option<String>,
    pub init_lane: Option<String>,
    pub resp_lane: Option<String>,
    pub payload: Option<Uint8Array>,
    pub fin: Option<bool>,
}

#[napi(object)]
pub struct NativeStreamEvent {
    /// `"message" | "end" | "cancelled"`
    pub kind: String,
    pub data: Option<Buffer>,
    pub aux: Option<u32>,
    pub code: Option<u32>,
    pub reason: Option<String>,
}

pub(crate) fn parse_stream_kind(s: Option<&str>) -> Result<StreamKind> {
    match s.unwrap_or("request") {
        "request" => Ok(StreamKind::Request),
        "channel" => Ok(StreamKind::Channel),
        "upload" => Ok(StreamKind::Upload),
        "download" => Ok(StreamKind::Download),
        "forward" => Ok(StreamKind::Forward),
        other => Err(coded_error(
            "invalid_stream_kind",
            format!("unknown stream kind {other:?}"),
        )),
    }
}

pub(crate) fn parse_lane_class(s: &str) -> Result<LaneClass> {
    match s {
        "control" => Ok(LaneClass::Control),
        "events" => Ok(LaneClass::Events),
        "bulk" => Ok(LaneClass::Bulk),
        other => Err(coded_error(
            "invalid_lane",
            format!("unknown lane {other:?}"),
        )),
    }
}

pub(crate) fn stream_kind_str(kind: StreamKind) -> &'static str {
    match kind {
        StreamKind::Request => "request",
        StreamKind::Channel => "channel",
        StreamKind::Upload => "upload",
        StreamKind::Download => "download",
        StreamKind::Forward => "forward",
    }
}

pub(crate) fn transport_kind_str(kind: &TransportKind) -> String {
    match kind {
        TransportKind::Stdio => "stdio".to_string(),
        TransportKind::Socket => "socket".to_string(),
        TransportKind::Ssh => "ssh".to_string(),
        TransportKind::Wss => "wss".to_string(),
        TransportKind::Rtc => "rtc".to_string(),
        TransportKind::Memory => "memory".to_string(),
        TransportKind::Custom(s) => s.clone(),
    }
}

fn cancel_code_from_u32(v: Option<u32>) -> CancelCode {
    CancelCode::from_u8(v.unwrap_or(CancelCode::Cancelled as u32) as u8)
}

fn convert_stream_event(ev: StreamEvent) -> NativeStreamEvent {
    match ev {
        StreamEvent::Message(msg) => NativeStreamEvent {
            kind: "message".to_string(),
            data: Some(Buffer::from(msg.data.to_vec())),
            aux: Some(msg.aux),
            code: None,
            reason: None,
        },
        StreamEvent::End => NativeStreamEvent {
            kind: "end".to_string(),
            data: None,
            aux: None,
            code: None,
            reason: None,
        },
        StreamEvent::Cancelled { code, reason } => NativeStreamEvent {
            kind: "cancelled".to_string(),
            data: None,
            aux: None,
            code: Some(u32::from(code.as_u8())),
            reason: Some(reason),
        },
    }
}

fn convert_stats(st: net_hublink::MuxStats) -> NativeMuxStats {
    NativeMuxStats {
        open_streams: st.open_streams as u32,
        opening_streams: st.opening_streams as u32,
        session_reassembly_bytes: st.session_reassembly_bytes as f64,
        session_recv_bytes: st.session_recv_bytes as f64,
        frames_sent: NativeLaneCounters {
            control: st.frames_sent[0] as f64,
            events: st.frames_sent[1] as f64,
            bulk: st.frames_sent[2] as f64,
        },
        frames_recv: NativeLaneCounters {
            control: st.frames_recv[0] as f64,
            events: st.frames_recv[1] as f64,
            bulk: st.frames_recv[2] as f64,
        },
    }
}

#[napi]
pub struct NativeHublinkSession {
    role: &'static str,
    transport_kind: String,
    encrypted: bool,
    mode: &'static str,
    proto: u32,
    api: u32,
    caps: Vec<String>,
    peer_build: String,
    peer_static_pub_key: Option<Vec<u8>>,
    device_id: Option<String>,
    handshake_hash: Option<Vec<u8>>,
    verify_key: Option<String>,
    mux: Multiplexer,
    incoming_streams: Arc<tokio::sync::Mutex<MuxReceiver<MuxStream>>>,
    session_messages: Arc<tokio::sync::Mutex<MuxReceiver<Bytes>>>,
}

impl Drop for NativeHublinkSession {
    fn drop(&mut self) {
        self.mux.close("handle_dropped");
    }
}

impl NativeHublinkSession {
    pub(crate) fn from_session(s: HublinkSession) -> Self {
        Self {
            role: match s.role {
                Role::Initiator => "initiator",
                Role::Responder => "responder",
            },
            transport_kind: transport_kind_str(&s.transport_kind),
            encrypted: s.encrypted,
            mode: match s.mode {
                SessionMode::Normal => "normal",
                SessionMode::Pairing => "pairing",
            },
            proto: s.proto,
            api: s.api,
            caps: s.caps,
            peer_build: s.peer_build,
            peer_static_pub_key: s.peer_static_pub_key.map(|k| k.to_vec()),
            device_id: s.device_id,
            handshake_hash: s.handshake_hash.map(|h| h.to_vec()),
            verify_key: s.verify_key,
            mux: s.mux,
            incoming_streams: Arc::new(tokio::sync::Mutex::new(s.incoming_streams)),
            session_messages: Arc::new(tokio::sync::Mutex::new(s.session_messages)),
        }
    }
}

#[napi]
impl NativeHublinkSession {
    #[napi(getter)]
    pub fn role(&self) -> String {
        self.role.to_string()
    }

    #[napi(getter)]
    pub fn transport_kind(&self) -> String {
        self.transport_kind.to_string()
    }

    #[napi(getter)]
    pub fn encrypted(&self) -> bool {
        self.encrypted
    }

    #[napi(getter)]
    pub fn mode(&self) -> String {
        self.mode.to_string()
    }

    #[napi(getter)]
    pub fn proto(&self) -> u32 {
        self.proto
    }

    #[napi(getter)]
    pub fn api(&self) -> u32 {
        self.api
    }

    #[napi(getter)]
    pub fn caps(&self) -> Vec<String> {
        self.caps.clone()
    }

    #[napi(getter)]
    pub fn peer_build(&self) -> String {
        self.peer_build.clone()
    }

    #[napi(getter)]
    pub fn peer_static_pub_key(&self) -> Option<Buffer> {
        self.peer_static_pub_key
            .as_ref()
            .map(|k| Buffer::from(k.clone()))
    }

    #[napi(getter)]
    pub fn device_id(&self) -> Option<String> {
        self.device_id.clone()
    }

    #[napi(getter)]
    pub fn handshake_hash(&self) -> Option<Buffer> {
        self.handshake_hash
            .as_ref()
            .map(|h| Buffer::from(h.clone()))
    }

    #[napi(getter)]
    pub fn verify_key(&self) -> Option<String> {
        self.verify_key.clone()
    }

    #[napi(getter)]
    pub fn is_closed(&self) -> bool {
        self.mux.is_closed()
    }

    #[napi(getter)]
    pub fn peer_goaway(&self) -> Option<String> {
        self.mux.peer_goaway()
    }

    #[napi]
    pub fn stats(&self) -> NativeMuxStats {
        convert_stats(self.mux.stats())
    }

    #[napi]
    pub fn open_stream(
        &self,
        opts: Option<NativeOpenStreamOptions>,
    ) -> Result<NativeHublinkStream> {
        let o = opts.unwrap_or(NativeOpenStreamOptions {
            kind: None,
            init_lane: None,
            resp_lane: None,
            payload: None,
            fin: None,
        });
        let kind = parse_stream_kind(o.kind.as_deref())?;
        let lanes = match (o.init_lane.as_deref(), o.resp_lane.as_deref()) {
            (Some(init), Some(resp)) => Some(StreamLanes {
                init: parse_lane_class(init)?,
                resp: parse_lane_class(resp)?,
            }),
            _ => None,
        };
        let payload = o
            .payload
            .map(|b| Bytes::copy_from_slice(b.as_ref()))
            .unwrap_or_default();
        let stream = self
            .mux
            .open_stream(OpenStreamOptions {
                kind,
                lanes,
                payload,
                fin: o.fin.unwrap_or(false),
            })
            .map_err(hublink_error)?;
        Ok(NativeHublinkStream::from_stream(stream))
    }

    #[napi]
    pub fn send_session_message(&self, data: Uint8Array) -> Result<()> {
        self.mux
            .send_session_message(data.as_ref())
            .map_err(hublink_error)
    }

    #[napi]
    pub async fn ping(&self, payload: Option<Uint8Array>, timeout_ms: Option<u32>) -> Result<f64> {
        let bytes = payload.map(|p| p.as_ref().to_vec()).unwrap_or_default();
        let timeout = Duration::from_millis(u64::from(timeout_ms.unwrap_or(10_000)));
        let rtt = self
            .mux
            .ping(&bytes, timeout)
            .await
            .map_err(hublink_error)?;
        Ok(rtt.as_secs_f64() * 1000.0)
    }

    #[napi]
    pub fn goaway(&self, code: Option<u32>, reason: Option<String>, grace_ms: Option<u32>) {
        within_runtime_if_available(|| {
            self.mux.goaway(
                code.unwrap_or(0) as u16,
                reason.as_deref().unwrap_or(""),
                Duration::from_millis(u64::from(grace_ms.unwrap_or(0))),
            );
        });
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.mux.close(reason.as_deref().unwrap_or("closed"));
    }

    #[napi]
    pub async fn next_stream(&self) -> Option<NativeHublinkStream> {
        let mut rx = self.incoming_streams.lock().await;
        rx.recv().await.map(NativeHublinkStream::from_stream)
    }

    #[napi]
    pub async fn next_session_message(&self) -> Option<Buffer> {
        let mut rx = self.session_messages.lock().await;
        rx.recv().await.map(|b| Buffer::from(b.to_vec()))
    }

    #[napi]
    pub async fn wait_closed(&self) -> String {
        self.mux.wait_closed().await
    }
}

struct HublinkStreamState {
    control: MuxStreamHandle,
    stream: Arc<tokio::sync::Mutex<Option<MuxStream>>>,
    idle_cancel: CancellationToken,
    splice_cancel: CancellationToken,
}

#[napi]
pub struct NativeHublinkStream {
    id: u32,
    kind: &'static str,
    send_lane: &'static str,
    recv_lane: &'static str,
    open_payload: Bytes,
    splice_handle: u32,
    state: Arc<HublinkStreamState>,
}

impl NativeHublinkStream {
    pub(crate) fn from_stream(stream: MuxStream) -> Self {
        let id = stream.id();
        let kind = stream_kind_str(stream.kind());
        let send_lane = stream.send_lane().as_str();
        let recv_lane = stream.recv_lane().as_str();
        let open_payload = stream.open_payload().clone();
        let control = stream.control_handle();

        let state = Arc::new(HublinkStreamState {
            control: control.clone(),
            stream: Arc::new(tokio::sync::Mutex::new(Some(stream))),
            idle_cancel: CancellationToken::new(),
            splice_cancel: CancellationToken::new(),
        });

        let st_for_splice = state.clone();
        let splice_handle = register_splice_handle(Box::new(move || {
            Box::pin(async move {
                st_for_splice.idle_cancel.cancel();
                st_for_splice.splice_cancel.cancel();

                let mut guard = st_for_splice.stream.lock().await;
                let stream = guard
                    .take()
                    .ok_or_else(|| coded_error("stream_closed", "hublink stream unavailable"))?;
                stream.resume();
                let ctl = stream.control_handle();
                let io = stream.into_io();
                let (reader, writer) = tokio::io::split(io);
                Ok(SpliceEndpoint {
                    reader: Box::new(reader),
                    writer: Box::new(writer),
                    reset: Box::new(move |reason| {
                        ctl.cancel(CancelCode::Cancelled, &reason.to_string());
                    }),
                })
            })
        }));

        Self {
            id,
            kind,
            send_lane,
            recv_lane,
            open_payload,
            splice_handle,
            state,
        }
    }
}

impl Drop for NativeHublinkStream {
    fn drop(&mut self) {
        let unclaimed = unregister_splice_handle(self.splice_handle);
        // If prepareSplice() was called and the handle was dropped before
        // spliceStreams() claimed it from the registry, cancel the stream so it
        // cannot leak (if claimed, spliceStreams() owns its lifecycle).
        if unclaimed && self.state.splice_cancel.is_cancelled() {
            self.state
                .control
                .cancel(CancelCode::Cancelled, "splice_abandoned");
        }
    }
}

#[napi]
impl NativeHublinkStream {
    #[napi(getter)]
    pub fn id(&self) -> u32 {
        self.id
    }

    #[napi(getter)]
    pub fn kind(&self) -> String {
        self.kind.to_string()
    }

    #[napi(getter)]
    pub fn send_lane(&self) -> String {
        self.send_lane.to_string()
    }

    #[napi(getter)]
    pub fn recv_lane(&self) -> String {
        self.recv_lane.to_string()
    }

    #[napi(getter)]
    pub fn open_payload(&self) -> Buffer {
        Buffer::from(self.open_payload.to_vec())
    }

    #[napi(getter)]
    pub fn is_closed(&self) -> bool {
        self.state.control.is_closed()
    }

    #[napi(getter)]
    pub fn recv_buffered_bytes(&self) -> u32 {
        self.state.control.recv_buffered_bytes() as u32
    }

    #[napi(getter)]
    pub fn splice_handle(&self) -> u32 {
        self.splice_handle
    }

    #[napi]
    pub fn prepare_splice(&self) {
        self.state.idle_cancel.cancel();
        self.state.splice_cancel.cancel();
    }

    #[napi]
    pub async fn send(&self, data: Uint8Array, fin: Option<bool>, aux: Option<u32>) -> Result<()> {
        let bytes = Bytes::copy_from_slice(data.as_ref());
        self.state
            .control
            .send(
                bytes,
                StreamSendOptions {
                    fin: fin.unwrap_or(false),
                    aux: aux.unwrap_or(0),
                },
            )
            .await
            .map_err(hublink_error)
    }

    #[napi]
    pub fn try_send(&self, data: Uint8Array, fin: Option<bool>, aux: Option<u32>) -> bool {
        let bytes = Bytes::copy_from_slice(data.as_ref());
        self.state.control.try_send(
            bytes,
            StreamSendOptions {
                fin: fin.unwrap_or(false),
                aux: aux.unwrap_or(0),
            },
        )
    }

    #[napi]
    pub fn end(&self) {
        self.state.control.end();
    }

    #[napi]
    pub fn cancel(&self, code: Option<u32>, reason: Option<String>) {
        unregister_splice_handle(self.splice_handle);
        self.state
            .control
            .cancel(cancel_code_from_u32(code), reason.as_deref().unwrap_or(""));
    }

    #[napi]
    pub fn pause(&self, bypass_bridge_control: bool) {
        let bypass = if bypass_bridge_control {
            Some(bridge_control_bypass())
        } else {
            None
        };
        self.state.control.pause(bypass);
    }

    #[napi]
    pub fn resume(&self) {
        self.state.control.resume();
    }

    /// Declares that `wait_readable()` / `try_recv()` will read this stream and
    /// ends `wait_terminal_if_idle()`.
    #[napi]
    pub fn attach(&self) {
        self.state.control.attach();
        self.state.idle_cancel.cancel();
    }

    /// Waits ONLY for cancellation or a pure remote FIN with zero buffered
    /// messages until `attach()` is called or `spliceStreams()` takes ownership.
    #[napi]
    pub async fn wait_terminal_if_idle(&self) -> Option<NativeStreamEvent> {
        let mut guard = self.state.stream.lock().await;
        let stream = guard.as_mut()?;
        tokio::select! {
            biased;
            _ = self.state.idle_cancel.cancelled() => None,
            _ = self.state.splice_cancel.cancelled() => None,
            ev = stream.wait_terminal_while_unattached() => ev.map(convert_stream_event),
        }
    }

    /// Waits until `try_recv()` has an event; `false` once none will come. Events
    /// are taken synchronously so that `pause()` in a handler holds the next one.
    #[napi]
    pub async fn wait_readable(&self) -> bool {
        let mut guard = self.state.stream.lock().await;
        let Some(stream) = guard.as_mut() else {
            return false;
        };
        tokio::select! {
            biased;
            _ = self.state.splice_cancel.cancelled() => false,
            readable = stream.wait_readable() => readable,
        }
    }

    #[napi]
    pub fn try_recv(&self) -> Option<NativeStreamEvent> {
        let mut guard = self.state.stream.try_lock().ok()?;
        guard.as_mut()?.try_recv().map(convert_stream_event)
    }
}

// ============================================================================
// Stage 2B-2 / Wave 4B: Synchronous L1-only Rust Stdio Mux
// ============================================================================

/// Maximum coalesced outbound wire bytes per `drain_outbound` call (256 KiB).
const STDIO_OUTBOUND_MAX_BYTES: usize = 256 << 10;

#[napi(object)]
pub struct NativeStdioL1MuxOptions {
    pub role: String,
    pub max_frame_bytes: Option<u32>,
    pub max_message_bytes: Option<u32>,
    pub initial_stream_window: Option<u32>,
    pub bulk_stream_window: Option<u32>,
    pub max_stream_recv_bytes: Option<u32>,
    pub max_session_recv_bytes: Option<u32>,
    pub max_session_reassembly_bytes: Option<u32>,
    pub max_concurrent_streams: Option<u32>,
    pub single_pipe_bulk_burst: Option<u32>,
}

#[napi(object)]
pub struct NativeStdioStreamInfo {
    pub id: u32,
    pub kind: String,
    pub send_lane: String,
    pub recv_lane: String,
    pub open_payload: Buffer,
}

/// Retained for crate-level re-export compatibility in `lib.rs`.
#[napi(object)]
pub struct NativeStdioStreamEvent {
    pub stream_id: u32,
    pub event: NativeStreamEvent,
}

/// Retained for crate-level re-export compatibility in `lib.rs`.
#[napi(object)]
pub struct NativeStdioBatch {
    pub outbound_wire: Vec<Buffer>,
    pub yield_bulk: bool,
    pub session_messages: Vec<Buffer>,
    pub new_streams: Vec<NativeStdioStreamInfo>,
    pub stream_events: Vec<NativeStdioStreamEvent>,
    pub retired_stream_ids: Vec<u32>,
    pub closed_reason: Option<String>,
}

#[napi(object)]
pub struct NativeStdioOutbound {
    pub outbound_wire: Option<Buffer>,
    pub yield_bulk: bool,
    pub retired_stream_ids: Vec<u32>,
    pub closed_reason: Option<String>,
}

#[napi(object)]
pub struct NativeStdioInbound {
    pub session_messages: Vec<Buffer>,
    pub new_streams: Vec<NativeStdioStreamInfo>,
    pub readable_stream_ids: Vec<u32>,
    pub should_pause_inbound: bool,
    pub closed_reason: Option<String>,
}

#[napi(object)]
pub struct NativeStdioOpenResult {
    pub stream: NativeStdioStreamInfo,
    pub outbound: NativeStdioOutbound,
}

#[napi(object)]
pub struct NativeStdioTrySendResult {
    pub ok: bool,
    pub outbound: NativeStdioOutbound,
}

struct StdioStreamEntry {
    stream: MuxStream,
    attached: bool,
    dirty: bool,
    retire_pending: bool,
}

struct StdioL1Inner {
    engine: MuxEngine,
    mux: Multiplexer,
    framer: ByteStreamFramer,
    max_wire: usize,
    incoming_streams: MuxReceiver<MuxStream>,
    session_messages: MuxReceiver<Bytes>,
    streams: HashMap<u32, StdioStreamEntry>,
    dirty_streams: Vec<u32>,
    retire_candidates: Vec<u32>,
    inbound_pause_high: usize,
    inbound_pause_low: usize,
    inbound_paused: bool,
    writable: bool,
    close_delivered: bool,
}

impl StdioL1Inner {
    fn mark_dirty(&mut self, id: u32) {
        if let Some(entry) = self.streams.get_mut(&id) {
            if !entry.dirty {
                entry.dirty = true;
                self.dirty_streams.push(id);
            }
        }
    }

    fn mark_retire_candidate(&mut self, id: u32) {
        if let Some(entry) = self.streams.get_mut(&id) {
            if !entry.retire_pending {
                entry.retire_pending = true;
                self.retire_candidates.push(id);
            }
        }
    }

    fn peek_inbound_pause(&self) -> bool {
        let recv_bytes = self.mux.stats().session_recv_bytes;
        if self.inbound_paused {
            recv_bytes > self.inbound_pause_low
        } else {
            recv_bytes >= self.inbound_pause_high
        }
    }

    fn update_inbound_pause(&mut self) -> bool {
        let recv_bytes = self.mux.stats().session_recv_bytes;
        if self.inbound_paused {
            if recv_bytes <= self.inbound_pause_low {
                self.inbound_paused = false;
            }
        } else if recv_bytes >= self.inbound_pause_high {
            self.inbound_paused = true;
        }
        self.inbound_paused
    }

    fn take_closed_reason(&mut self) -> Option<String> {
        if self.engine.is_closed() && !self.close_delivered {
            self.close_delivered = true;
            Some(
                self.engine
                    .close_reason()
                    .unwrap_or_else(|| "closed".to_string()),
            )
        } else {
            None
        }
    }

    fn drain_inbound(&mut self) -> NativeStdioInbound {
        let mut session_messages = Vec::new();
        while let Ok(m) = self.session_messages.try_recv() {
            session_messages.push(Buffer::from(m.to_vec()));
        }

        let mut new_streams = Vec::new();
        while let Ok(st) = self.incoming_streams.try_recv() {
            let id = st.id();
            let info = NativeStdioStreamInfo {
                id,
                kind: stream_kind_str(st.kind()).to_string(),
                send_lane: st.send_lane().as_str().to_string(),
                recv_lane: st.recv_lane().as_str().to_string(),
                open_payload: Buffer::from(st.open_payload().to_vec()),
            };
            self.streams.insert(
                id,
                StdioStreamEntry {
                    stream: st,
                    attached: false,
                    dirty: true,
                    retire_pending: false,
                },
            );
            self.dirty_streams.push(id);
            new_streams.push(info);
        }

        let mut readable_stream_ids = Vec::with_capacity(self.dirty_streams.len());
        for id in self.dirty_streams.drain(..) {
            if let Some(entry) = self.streams.get_mut(&id) {
                entry.dirty = false;
                readable_stream_ids.push(id);
            }
        }

        let should_pause_inbound = self.peek_inbound_pause();
        let closed_reason = self.take_closed_reason();

        NativeStdioInbound {
            session_messages,
            new_streams,
            readable_stream_ids,
            should_pause_inbound,
            closed_reason,
        }
    }

    fn drain_outbound(&mut self, reset_burst: bool) -> NativeStdioOutbound {
        if reset_burst {
            self.engine.reset_bulk_burst();
        }

        let mut wire_buf: Vec<u8> = Vec::new();
        let mut yield_bulk = false;
        let mut committed_any = false;

        while self.writable && !self.engine.is_closed() {
            if wire_buf.len() >= STDIO_OUTBOUND_MAX_BYTES {
                yield_bulk = true;
                break;
            }
            match self.engine.poll_outbound([true, true, true]) {
                PollOutbound::None => break,
                PollOutbound::YieldBulk => {
                    yield_bulk = true;
                    break;
                }
                PollOutbound::Frame { frame, commit, .. } => {
                    if frame.len() > self.max_wire || frame.len() > u32::MAX as usize {
                        let reason = format!(
                            "transport message {} exceeds maxMessage {}",
                            frame.len(),
                            self.max_wire
                        );
                        if let Some(c) = commit {
                            self.engine.fail_frame(c, &reason);
                        }
                        self.engine.on_transport_closed(&reason);
                        break;
                    }
                    wire_buf.reserve(LENGTH_PREFIX_BYTES + frame.len());
                    wire_buf.extend_from_slice(&(frame.len() as u32).to_be_bytes());
                    wire_buf.extend_from_slice(&frame);
                    if let Some(c) = commit {
                        self.engine.commit_frame(c);
                        committed_any = true;
                    }
                }
            }
        }

        let mut retired_stream_ids = Vec::new();
        if committed_any && !self.retire_candidates.is_empty() {
            let candidates = std::mem::take(&mut self.retire_candidates);
            for id in candidates {
                if let Some(entry) = self.streams.get(&id) {
                    if entry.stream.is_finished() {
                        self.streams.remove(&id);
                        retired_stream_ids.push(id);
                    } else {
                        self.retire_candidates.push(id);
                    }
                }
            }
        }

        let closed_reason = self.take_closed_reason();
        let outbound_wire = if wire_buf.is_empty() {
            None
        } else {
            Some(Buffer::from(wire_buf))
        };

        NativeStdioOutbound {
            outbound_wire,
            yield_bulk,
            retired_stream_ids,
            closed_reason,
        }
    }
}

/// Synchronous L1-only Rust hublink multiplexer for local desktop `stdio`
/// IPC (`backend/hosts/desktop/mux.ts`), preserving `maxFrameBytes = 65535`,
/// `singlePipeBulkBurst = 1`, coalesced 256 KiB outbound writes, O(dirty)
/// dispatch, and strict pull-based receive-side `pause()` backpressure.
#[napi]
pub struct NativeStdioL1Mux {
    inner: Mutex<StdioL1Inner>,
}

#[napi]
impl NativeStdioL1Mux {
    #[napi(constructor)]
    pub fn new(opts: NativeStdioL1MuxOptions) -> Result<Self> {
        let role = match opts.role.as_str() {
            "initiator" => Role::Initiator,
            "responder" => Role::Responder,
            other => {
                return Err(coded_error(
                    "invalid_role",
                    format!("expected initiator or responder, got {other:?}"),
                ));
            }
        };
        let max_wire = opts
            .max_frame_bytes
            .map(|v| (v as usize).max(MAX_WIRE_FRAME))
            .unwrap_or(MAX_WIRE_FRAME);
        let framer_max = max_wire.max(MIN_MAX_MESSAGE);
        let mux_opts = build_mux_options(
            role,
            true,
            Some(NativeMuxOptions {
                max_frame_bytes: Some(opts.max_frame_bytes.unwrap_or(MAX_WIRE_FRAME as u32)),
                max_message_bytes: opts.max_message_bytes,
                initial_stream_window: opts.initial_stream_window,
                bulk_stream_window: opts.bulk_stream_window,
                max_stream_recv_bytes: opts.max_stream_recv_bytes,
                max_session_recv_bytes: opts.max_session_recv_bytes,
                max_session_reassembly_bytes: opts.max_session_reassembly_bytes,
                max_concurrent_streams: opts.max_concurrent_streams,
                single_pipe_bulk_burst: Some(opts.single_pipe_bulk_burst.unwrap_or(1)),
            }),
        );
        let pause_ceiling = mux_opts
            .max_session_recv_bytes
            .min(mux_opts.max_stream_recv_bytes);
        let inbound_pause_high = (pause_ceiling / 2).max(1);
        let inbound_pause_low = pause_ceiling / 4;

        let framer = ByteStreamFramer::new(framer_max).map_err(|e| hublink_error(e.into()))?;
        let (engine, mux, incoming_streams, session_messages) =
            MuxEngine::new(mux_opts).map_err(hublink_error)?;

        Ok(Self {
            inner: Mutex::new(StdioL1Inner {
                engine,
                mux,
                framer,
                max_wire,
                incoming_streams,
                session_messages,
                streams: HashMap::new(),
                dirty_streams: Vec::new(),
                retire_candidates: Vec::new(),
                inbound_pause_high,
                inbound_pause_low,
                inbound_paused: false,
                writable: true,
                close_delivered: false,
            }),
        })
    }

    #[napi(getter)]
    pub fn is_closed(&self) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.engine.is_closed()
    }

    #[napi(getter)]
    pub fn should_pause_inbound(&self) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.update_inbound_pause()
    }

    #[napi]
    pub fn stats(&self) -> NativeMuxStats {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        convert_stats(inner.mux.stats())
    }

    #[napi]
    pub fn set_writable(&self, writable: bool) -> NativeStdioOutbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.writable = writable;
        inner.drain_outbound(writable)
    }

    #[napi]
    pub fn push_wire(&self, chunk: Uint8Array) -> NativeStdioInbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.engine.is_closed() {
            let mut frames = Vec::new();
            let res = inner.framer.push(chunk.as_ref(), |msg| {
                frames.push(msg);
            });
            match res {
                Ok(()) => {
                    for frame in frames {
                        if inner.engine.is_closed() {
                            break;
                        }
                        let stream_id = if frame.len() >= FRAME_HEADER_LEN {
                            u32::from_be_bytes([frame[2], frame[3], frame[4], frame[5]])
                        } else {
                            0
                        };
                        inner
                            .engine
                            .handle_incoming(LaneClass::Control, frame, true);
                        if stream_id != 0 {
                            inner.mark_dirty(stream_id);
                        }
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    inner.engine.on_transport_closed(&msg);
                }
            }
        }
        inner.drain_inbound()
    }

    #[napi]
    pub fn flush_outbound(&self) -> NativeStdioOutbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.drain_outbound(true)
    }

    #[napi]
    pub fn send_session_message(&self, data: Uint8Array) -> Result<NativeStdioOutbound> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .mux
            .send_session_message(data.as_ref())
            .map_err(hublink_error)?;
        Ok(inner.drain_outbound(true))
    }

    #[napi]
    pub fn open_stream(
        &self,
        kind: String,
        payload: Uint8Array,
        fin: Option<bool>,
    ) -> Result<NativeStdioOpenResult> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let is_fin = fin.unwrap_or(false);
        let st = inner
            .mux
            .open_stream(OpenStreamOptions {
                kind: parse_stream_kind(Some(&kind))?,
                lanes: None,
                payload: Bytes::copy_from_slice(payload.as_ref()),
                fin: is_fin,
            })
            .map_err(hublink_error)?;
        let id = st.id();
        let info = NativeStdioStreamInfo {
            id,
            kind: stream_kind_str(st.kind()).to_string(),
            send_lane: st.send_lane().as_str().to_string(),
            recv_lane: st.recv_lane().as_str().to_string(),
            open_payload: Buffer::from(st.open_payload().to_vec()),
        };
        inner.streams.insert(
            id,
            StdioStreamEntry {
                stream: st,
                attached: false,
                dirty: false,
                retire_pending: false,
            },
        );
        if is_fin {
            inner.mark_retire_candidate(id);
        }
        let outbound = inner.drain_outbound(true);
        Ok(NativeStdioOpenResult {
            stream: info,
            outbound,
        })
    }

    #[napi]
    pub fn stream_attach(&self, stream_id: u32) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get_mut(&stream_id) {
            entry.attached = true;
            entry.stream.control_handle().attach();
        }
    }

    #[napi]
    pub fn stream_try_recv(&self, stream_id: u32) -> Option<NativeStreamEvent> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let closed = inner.engine.is_closed();
        let entry = inner.streams.get_mut(&stream_id)?;
        let ev = if entry.attached || closed {
            entry.stream.try_recv()
        } else {
            entry.stream.try_recv_terminal_unattached()
        };
        if entry.stream.is_finished() || (closed && ev.is_none()) {
            inner.streams.remove(&stream_id);
        }
        ev.map(convert_stream_event)
    }

    #[napi]
    pub fn stream_is_retired(&self, stream_id: u32) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        !inner.streams.contains_key(&stream_id)
    }

    #[napi]
    pub fn stream_try_send(
        &self,
        stream_id: u32,
        data: Uint8Array,
        fin: Option<bool>,
        aux: Option<u32>,
    ) -> NativeStdioTrySendResult {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let is_fin = fin.unwrap_or(false);
        let ok = inner
            .streams
            .get(&stream_id)
            .map(|e| {
                e.stream.try_send(
                    Bytes::copy_from_slice(data.as_ref()),
                    StreamSendOptions {
                        fin: is_fin,
                        aux: aux.unwrap_or(0),
                    },
                )
            })
            .unwrap_or(false);
        if ok && is_fin {
            inner.mark_retire_candidate(stream_id);
        }
        let outbound = inner.drain_outbound(true);
        NativeStdioTrySendResult { ok, outbound }
    }

    #[napi]
    pub fn stream_end(&self, stream_id: u32) -> NativeStdioOutbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry.stream.end();
            inner.mark_retire_candidate(stream_id);
        }
        inner.drain_outbound(true)
    }

    #[napi]
    pub fn stream_cancel(
        &self,
        stream_id: u32,
        code: Option<u32>,
        reason: Option<String>,
    ) -> NativeStdioOutbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry
                .stream
                .cancel(cancel_code_from_u32(code), reason.as_deref().unwrap_or(""));
            inner.mark_retire_candidate(stream_id);
        }
        inner.drain_outbound(true)
    }

    #[napi]
    pub fn stream_pause(&self, stream_id: u32, bypass_bridge_control: bool) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry.stream.pause(if bypass_bridge_control {
                Some(bridge_control_bypass())
            } else {
                None
            });
        }
    }

    #[napi]
    pub fn stream_resume(&self, stream_id: u32) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry.stream.resume();
        }
    }

    #[napi]
    pub fn stream_is_closed(&self, stream_id: u32) -> bool {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .streams
            .get(&stream_id)
            .map(|e| e.stream.is_closed())
            .unwrap_or(true)
    }

    #[napi]
    pub fn stream_recv_buffered_bytes(&self, stream_id: u32) -> u32 {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .streams
            .get(&stream_id)
            .map(|e| e.stream.recv_buffered_bytes() as u32)
            .unwrap_or(0)
    }

    #[napi]
    pub fn on_transport_closed(&self, reason: Option<String>) -> NativeStdioOutbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .engine
            .on_transport_closed(reason.as_deref().unwrap_or("closed"));
        inner.drain_outbound(true)
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) -> NativeStdioOutbound {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let r = reason.as_deref().unwrap_or("closed");
        inner.mux.close(r);
        inner.engine.on_transport_closed(r);
        inner.drain_outbound(true)
    }
}

// ============================================================================
// Wave 4D: Shared Noise IK Keypair / Device-Lookup Helpers & L0 Bridges
// ============================================================================

const BRIDGE_HIGH_WATER: usize = 2 << 20; // 2 MiB
const BRIDGE_LOW_WATER: usize = 512 << 10; // 512 KiB
const MESSAGE_BRIDGE_MAX_BATCH: usize = 64;

pub(crate) fn to_key_32(bytes: &[u8], label: &str) -> Result<[u8; DH_LEN]> {
    bytes.try_into().map_err(|_| {
        coded_error(
            "invalid_config",
            format!("{label} must be {DH_LEN} bytes, got {}", bytes.len()),
        )
    })
}

pub(crate) fn to_keypair(priv_bytes: &[u8], pub_bytes: &[u8]) -> Result<X25519KeyPair> {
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

pub(crate) fn parse_transport_kind(kind: &str) -> TransportKind {
    match kind {
        "stdio" => TransportKind::Stdio,
        "socket" => TransportKind::Socket,
        "ssh" => TransportKind::Ssh,
        "wss" => TransportKind::Wss,
        "rtc" => TransportKind::Rtc,
        "memory" => TransportKind::Memory,
        other => TransportKind::Custom(other.to_string()),
    }
}

pub(crate) type PendingLookup = (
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

impl NativeDeviceLookupRequest {
    pub(crate) fn new(
        pubkey: [u8; DH_LEN],
        hello: Hello,
        reply: oneshot::Sender<std::result::Result<DeviceLookupResult, String>>,
    ) -> Self {
        Self {
            pubkey,
            hello: hello.into(),
            reply: Mutex::new(Some(reply)),
        }
    }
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

#[cfg_attr(test, allow(dead_code))]
#[napi(object)]
pub struct NativeHublinkClientOptions {
    pub hello: NativeHello,
    pub static_private_key: Uint8Array,
    pub static_public_key: Uint8Array,
    pub server_static_pub_key: Uint8Array,
    pub handshake_timeout_ms: Option<u32>,
    pub mux: Option<NativeMuxOptions>,
}

#[cfg_attr(test, allow(dead_code))]
#[napi(object)]
pub struct NativeHublinkServerOptions {
    pub hello: NativeHello,
    pub static_private_key: Uint8Array,
    pub static_public_key: Uint8Array,
    pub handshake_timeout_ms: Option<u32>,
    pub reject_close_delay_ms: Option<u32>,
    pub mux: Option<NativeMuxOptions>,
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_client_session_options(
    hello: NativeHello,
    static_private_key: &[u8],
    static_public_key: &[u8],
    server_static_pub_key: &[u8],
    handshake_timeout_ms: Option<u32>,
    mux: Option<NativeMuxOptions>,
    single_pipe: bool,
) -> Result<ClientSessionOptions> {
    let static_kp = to_keypair(static_private_key, static_public_key)?;
    let server_pk = to_key_32(server_static_pub_key, "server_static_pub_key")?;
    let mut opts = ClientSessionOptions::new(hello.into(), static_kp, server_pk);
    opts.handshake_timeout = handshake_timeout_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_HANDSHAKE_TIMEOUT);
    if let Some(m) = mux {
        opts.mux = Some(build_mux_options(Role::Initiator, single_pipe, Some(m)));
    }
    Ok(opts)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_server_session_options(
    hello: NativeHello,
    static_private_key: &[u8],
    static_public_key: &[u8],
    handshake_timeout_ms: Option<u32>,
    reject_close_delay_ms: Option<u32>,
    mux: Option<NativeMuxOptions>,
    single_pipe: bool,
) -> Result<ServerSessionOptions> {
    let static_kp = to_keypair(static_private_key, static_public_key)?;
    let mut opts = ServerSessionOptions::new(hello.into(), static_kp);
    opts.handshake_timeout = handshake_timeout_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_HANDSHAKE_TIMEOUT);
    opts.reject_close_delay = reject_close_delay_ms
        .map(|ms| Duration::from_millis(u64::from(ms)))
        .unwrap_or(DEFAULT_REJECT_CLOSE_DELAY);
    if let Some(m) = mux {
        opts.mux = Some(build_mux_options(Role::Responder, single_pipe, Some(m)));
    }
    Ok(opts)
}

// ----------------------------------------------------------------------------
// Mode A: Message-Framed Bridge (`NativeHublinkMessageBridge`, for WSS & generic)
// ----------------------------------------------------------------------------

#[napi(object)]
pub struct NativeHublinkMessageBridgeOptions {
    pub kind: String,
    pub max_message: Option<u32>,
    pub single_pipe: Option<bool>,
    pub high_water_mark: Option<u32>,
    pub low_water_mark: Option<u32>,
}

struct MessageOutQueue {
    msgs: VecDeque<Bytes>,
    bytes: usize,
    closed: bool,
    paused: bool,
    close_reason: Option<String>,
}

const MESSAGE_BRIDGE_HIGH_MSGS: usize = MAX_PENDING_MESSAGES / 2;
const MESSAGE_BRIDGE_LOW_MSGS: usize = MAX_PENDING_MESSAGES / 4;

struct MessageInQueue {
    msgs: VecDeque<(LaneClass, Vec<u8>)>,
    bytes: usize,
    forwarded_bytes: usize,
    forwarded_msgs: usize,
    eof: bool,
    eof_reason: Option<String>,
}

struct TrackedInboundBytes {
    data: Vec<u8>,
    shared: Arc<MessageBridgeShared>,
}

impl AsRef<[u8]> for TrackedInboundBytes {
    fn as_ref(&self) -> &[u8] {
        &self.data
    }
}

impl Drop for TrackedInboundBytes {
    fn drop(&mut self) {
        let len = self.data.len();
        let (wake_forwarder, wake_writer) = {
            let mut inq = self.shared.in_q.lock().unwrap_or_else(|e| e.into_inner());
            inq.forwarded_bytes = inq.forwarded_bytes.saturating_sub(len);
            inq.forwarded_msgs = inq.forwarded_msgs.saturating_sub(1);
            let in_flight_bytes = inq.bytes.saturating_add(inq.forwarded_bytes);
            let in_flight_msgs = inq.msgs.len().saturating_add(inq.forwarded_msgs);
            let wake_fwd = !inq.msgs.is_empty()
                && (inq.forwarded_msgs == 0
                    || (inq.forwarded_bytes < self.shared.high_water_mark
                        && inq.forwarded_msgs < MESSAGE_BRIDGE_HIGH_MSGS));
            let wake_wr = in_flight_bytes <= self.shared.low_water_mark
                && in_flight_msgs <= MESSAGE_BRIDGE_LOW_MSGS;
            (wake_fwd, wake_wr)
        };
        if wake_forwarder {
            self.shared.in_readable_notify.notify_one();
        }
        if wake_writer {
            self.shared.in_writable_notify.notify_waiters();
        }
    }
}

struct MessageBridgeShared {
    kind: TransportKind,
    max_message: usize,
    single_pipe: bool,
    high_water_mark: usize,
    low_water_mark: usize,
    hard_byte_limit: usize,
    out_q: Mutex<MessageOutQueue>,
    out_readable_notify: Notify,
    close_notify: Notify,
    in_q: Mutex<MessageInQueue>,
    in_readable_notify: Notify,
    in_writable_notify: Notify,
    event_tx: mpsc::UnboundedSender<L0Event>,
    closed_event_sent: AtomicBool,
}

impl MessageBridgeShared {
    fn send_closed_event_once(&self, reason: &str) {
        if !self.closed_event_sent.swap(true, Ordering::AcqRel) {
            let r = if reason.is_empty() {
                "closed".to_string()
            } else {
                reason.to_string()
            };
            let _ = self.event_tx.send(L0Event::Closed { reason: r });
        }
    }

    fn close_from_rust(&self, reason: &str) {
        let r = if reason.is_empty() {
            "closed".to_string()
        } else {
            reason.to_string()
        };
        {
            let mut out = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
            if !out.closed {
                out.closed = true;
                out.close_reason = Some(r.clone());
            }
        }
        self.out_readable_notify.notify_waiters();
        self.close_notify.notify_waiters();
        {
            let mut inq = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
            inq.eof = true;
            inq.eof_reason.get_or_insert_with(|| r.clone());
            inq.msgs.clear();
            inq.bytes = 0;
        }
        self.in_readable_notify.notify_waiters();
        self.in_writable_notify.notify_waiters();
        self.send_closed_event_once(&r);
    }

    /// Peer/JS transport closed: keep already-pushed inbound messages queued so
    /// `spawn_inbound_forwarder` (the sole emitter of `L0Event::Closed` for
    /// JS-initiated closes) delivers every in-flight & queued frame strictly
    /// before emitting `L0Event::Closed`.
    fn close_from_js(&self, reason: &str) {
        let r = if reason.is_empty() {
            "closed".to_string()
        } else {
            reason.to_string()
        };
        {
            let mut out = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
            if !out.closed {
                out.closed = true;
                out.close_reason = Some(r.clone());
            }
        }
        self.out_readable_notify.notify_waiters();
        self.close_notify.notify_waiters();
        {
            let mut inq = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
            inq.eof = true;
            inq.eof_reason.get_or_insert_with(|| r.clone());
        }
        self.in_readable_notify.notify_waiters();
        self.in_writable_notify.notify_waiters();
    }

    async fn wait_closed(&self) -> String {
        loop {
            let notified = self.close_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let out = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
                if out.closed {
                    return out
                        .close_reason
                        .clone()
                        .unwrap_or_else(|| "closed".to_string());
                }
            }
            notified.await;
        }
    }

    fn push_inbound(&self, lane: LaneClass, data: &[u8]) -> bool {
        let overflow = {
            let mut inq = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
            if inq.eof {
                return false;
            }
            let in_flight_bytes = inq
                .bytes
                .saturating_add(inq.forwarded_bytes)
                .saturating_add(data.len());
            let in_flight_msgs = inq
                .msgs
                .len()
                .saturating_add(inq.forwarded_msgs)
                .saturating_add(1);
            if in_flight_bytes > self.hard_byte_limit || in_flight_msgs > MAX_PENDING_MESSAGES {
                true
            } else {
                let wire_lane = if self.single_pipe {
                    LaneClass::Control
                } else {
                    lane
                };
                inq.bytes = inq.bytes.saturating_add(data.len());
                inq.msgs.push_back((wire_lane, data.to_vec()));
                let writable = in_flight_bytes < self.high_water_mark
                    && in_flight_msgs < MESSAGE_BRIDGE_HIGH_MSGS;
                drop(inq);
                self.in_readable_notify.notify_one();
                return writable;
            }
        };
        if overflow {
            self.close_from_rust("inbound_overflow");
        }
        false
    }

    async fn wait_inbound_writable(&self) {
        loop {
            let notified = self.in_writable_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let inq = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
                let in_flight_bytes = inq.bytes.saturating_add(inq.forwarded_bytes);
                let in_flight_msgs = inq.msgs.len().saturating_add(inq.forwarded_msgs);
                if inq.eof
                    || (in_flight_bytes <= self.low_water_mark
                        && in_flight_msgs <= MESSAGE_BRIDGE_LOW_MSGS)
                {
                    return;
                }
            }
            notified.await;
        }
    }

    async fn pull_outbound(&self) -> Option<Vec<Buffer>> {
        loop {
            let notified = self.out_readable_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            let (batch, emit_drain) = {
                let mut out = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
                if !out.msgs.is_empty() {
                    let mut batch =
                        Vec::with_capacity(out.msgs.len().min(MESSAGE_BRIDGE_MAX_BATCH));
                    let mut drained = 0usize;
                    while let Some(msg) = out.msgs.pop_front() {
                        drained += msg.len();
                        batch.push(Buffer::from(msg.to_vec()));
                        if batch.len() >= MESSAGE_BRIDGE_MAX_BATCH || drained >= self.low_water_mark
                        {
                            break;
                        }
                    }
                    out.bytes = out.bytes.saturating_sub(drained);
                    let emit_drain = out.paused && !out.closed && out.bytes <= self.low_water_mark;
                    if emit_drain {
                        out.paused = false;
                    }
                    (Some(batch), emit_drain)
                } else if out.closed {
                    return None;
                } else {
                    (None, false)
                }
            };

            if emit_drain {
                if self.single_pipe {
                    let _ = self.event_tx.send(L0Event::Drain {
                        lane: LaneClass::Control,
                    });
                } else {
                    for lane in LaneClass::ALL {
                        let _ = self.event_tx.send(L0Event::Drain { lane });
                    }
                }
            }

            if let Some(b) = batch {
                return Some(b);
            }
            notified.await;
        }
    }

    fn spawn_inbound_forwarder(self: &Arc<Self>) {
        let shared = self.clone();
        tokio::spawn(async move {
            loop {
                let notified = shared.in_readable_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                if shared.event_tx.is_closed() {
                    let mut inq = shared.in_q.lock().unwrap_or_else(|e| e.into_inner());
                    inq.eof = true;
                    inq.msgs.clear();
                    inq.bytes = 0;
                    drop(inq);
                    shared.in_writable_notify.notify_waiters();
                    return;
                }

                let (batch, eof_reason, has_more_forwardable) = {
                    let mut inq = shared.in_q.lock().unwrap_or_else(|e| e.into_inner());
                    let can_forward = inq.forwarded_msgs == 0
                        || (inq.forwarded_bytes < shared.high_water_mark
                            && inq.forwarded_msgs < MESSAGE_BRIDGE_HIGH_MSGS);
                    if !inq.msgs.is_empty() && can_forward {
                        let mut batch =
                            Vec::with_capacity(inq.msgs.len().min(MESSAGE_BRIDGE_MAX_BATCH));
                        let mut drained = 0usize;
                        while let Some((lane, data)) = inq.msgs.pop_front() {
                            let len = data.len();
                            inq.bytes = inq.bytes.saturating_sub(len);
                            inq.forwarded_bytes = inq.forwarded_bytes.saturating_add(len);
                            inq.forwarded_msgs = inq.forwarded_msgs.saturating_add(1);
                            drained = drained.saturating_add(len);
                            batch.push((
                                lane,
                                Bytes::from_owner(TrackedInboundBytes {
                                    data,
                                    shared: shared.clone(),
                                }),
                            ));
                            if batch.len() >= MESSAGE_BRIDGE_MAX_BATCH
                                || drained >= shared.low_water_mark.max(1)
                                || inq.forwarded_bytes >= shared.high_water_mark
                                || inq.forwarded_msgs >= MESSAGE_BRIDGE_HIGH_MSGS
                            {
                                break;
                            }
                        }
                        let eof_after = if inq.msgs.is_empty() && inq.eof {
                            Some(
                                inq.eof_reason
                                    .clone()
                                    .unwrap_or_else(|| "closed".to_string()),
                            )
                        } else {
                            None
                        };
                        let more = !inq.msgs.is_empty()
                            && inq.forwarded_bytes < shared.high_water_mark
                            && inq.forwarded_msgs < MESSAGE_BRIDGE_HIGH_MSGS;
                        (batch, eof_after, more)
                    } else if inq.msgs.is_empty() && inq.eof {
                        let r = inq
                            .eof_reason
                            .clone()
                            .unwrap_or_else(|| "closed".to_string());
                        (Vec::new(), Some(r), false)
                    } else {
                        (Vec::new(), None, false)
                    }
                };

                for (lane, payload) in batch {
                    if shared
                        .event_tx
                        .send(L0Event::Message { lane, payload })
                        .is_err()
                    {
                        let mut inq = shared.in_q.lock().unwrap_or_else(|e| e.into_inner());
                        inq.eof = true;
                        inq.msgs.clear();
                        inq.bytes = 0;
                        drop(inq);
                        shared.in_writable_notify.notify_waiters();
                        return;
                    }
                }

                if let Some(reason) = eof_reason {
                    shared.send_closed_event_once(&reason);
                    return;
                }

                // Yield between chunks so the mux driver processes inbound frames
                // before we move more from `in_q`.
                if has_more_forwardable {
                    tokio::task::yield_now().await;
                    continue;
                }

                notified.await;
            }
        });
    }
}

impl L0Sender for MessageBridgeShared {
    fn kind(&self) -> &TransportKind {
        &self.kind
    }

    fn max_message(&self) -> usize {
        self.max_message
    }

    fn is_single_pipe(&self) -> bool {
        self.single_pipe
    }

    fn try_send(&self, _lane: LaneClass, msg: Bytes) -> SendOutcome {
        let mut out = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
        if out.closed {
            return SendOutcome::Closed;
        }
        if msg.len() > self.max_message {
            drop(out);
            self.close_from_rust("message_too_large");
            return SendOutcome::Closed;
        }
        out.bytes += msg.len();
        out.msgs.push_back(msg);
        let backpressured = out.bytes >= self.high_water_mark;
        if backpressured {
            out.paused = true;
        }
        drop(out);
        self.out_readable_notify.notify_one();
        if backpressured {
            SendOutcome::Backpressured
        } else {
            SendOutcome::Sent
        }
    }

    fn close(&self, reason: &str) {
        self.close_from_rust(reason);
    }
}

#[napi]
pub struct NativeHublinkMessageBridge {
    shared: Arc<MessageBridgeShared>,
    events_rx: Mutex<Option<mpsc::UnboundedReceiver<L0Event>>>,
}

impl Drop for NativeHublinkMessageBridge {
    fn drop(&mut self) {
        self.shared.close_from_js("bridge_dropped");
    }
}

impl NativeHublinkMessageBridge {
    fn take_transport(&self) -> Result<L0Transport> {
        let rx = self
            .events_rx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| {
                coded_error(
                    "bridge_already_attached",
                    "hublink message bridge already attached to a session",
                )
            })?;
        within_runtime_if_available(|| {
            self.shared.spawn_inbound_forwarder();
        });
        Ok(L0Transport {
            sender: self.shared.clone(),
            events: rx,
        })
    }
}

#[napi]
pub fn hublink_create_message_bridge(
    opts: NativeHublinkMessageBridgeOptions,
) -> Result<NativeHublinkMessageBridge> {
    let max_message = opts
        .max_message
        .map(|v| v as usize)
        .unwrap_or(MIN_MAX_MESSAGE);
    if max_message < MIN_MAX_MESSAGE {
        return Err(coded_error(
            "invalid_config",
            format!("maxMessage must be >= {MIN_MAX_MESSAGE}, got {max_message}"),
        ));
    }
    let high_water_mark = opts
        .high_water_mark
        .map(|v| (v as usize).max(1))
        .unwrap_or(BRIDGE_HIGH_WATER);
    let low_water_mark = opts
        .low_water_mark
        .map(|v| (v as usize).min(high_water_mark.saturating_sub(1)))
        .unwrap_or_else(|| BRIDGE_LOW_WATER.min(high_water_mark.saturating_sub(1)));

    let (event_tx, event_rx) = mpsc::unbounded_channel();
    let hard_byte_limit = high_water_mark.saturating_mul(2).max(max_message);
    let shared = Arc::new(MessageBridgeShared {
        kind: parse_transport_kind(&opts.kind),
        max_message,
        single_pipe: opts.single_pipe.unwrap_or(true),
        high_water_mark,
        low_water_mark,
        hard_byte_limit,
        out_q: Mutex::new(MessageOutQueue {
            msgs: VecDeque::new(),
            bytes: 0,
            closed: false,
            paused: false,
            close_reason: None,
        }),
        out_readable_notify: Notify::new(),
        close_notify: Notify::new(),
        in_q: Mutex::new(MessageInQueue {
            msgs: VecDeque::new(),
            bytes: 0,
            forwarded_bytes: 0,
            forwarded_msgs: 0,
            eof: false,
            eof_reason: None,
        }),
        in_readable_notify: Notify::new(),
        in_writable_notify: Notify::new(),
        event_tx,
        closed_event_sent: AtomicBool::new(false),
    });

    Ok(NativeHublinkMessageBridge {
        shared,
        events_rx: Mutex::new(Some(event_rx)),
    })
}

#[napi]
impl NativeHublinkMessageBridge {
    #[napi(getter)]
    pub fn close_reason(&self) -> Option<String> {
        self.shared
            .out_q
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .close_reason
            .clone()
    }

    #[napi]
    pub fn push_inbound(&self, msg: Uint8Array, lane: Option<String>) -> Result<bool> {
        let lane_class = match lane.as_deref() {
            Some(l) => parse_lane_class(l)?,
            None => LaneClass::Control,
        };
        Ok(self.shared.push_inbound(lane_class, msg.as_ref()))
    }

    #[napi]
    pub async fn wait_inbound_writable(&self) {
        self.shared.wait_inbound_writable().await;
    }

    #[napi]
    pub async fn pull_outbound(&self) -> Option<Vec<Buffer>> {
        self.shared.pull_outbound().await
    }

    #[napi]
    pub async fn wait_closed(&self) -> String {
        self.shared.wait_closed().await
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.shared
            .close_from_js(reason.as_deref().unwrap_or("closed"));
    }
}

// ----------------------------------------------------------------------------
// Mode B: Raw Byte-Stream Bridge (`NativeHublinkByteStreamBridge`, SSH / socket)
// ----------------------------------------------------------------------------

#[napi(object)]
pub struct NativeHublinkByteStreamBridgeOptions {
    pub kind: String,
    pub max_message: Option<u32>,
    pub initial_bytes: Option<Uint8Array>,
    pub high_water_mark: Option<u32>,
    pub low_water_mark: Option<u32>,
}

struct TrackingL0Sender {
    inner: Arc<dyn L0Sender>,
    close_reason: Arc<Mutex<Option<String>>>,
    closed: Arc<AtomicBool>,
    closed_notify: Arc<Notify>,
}

impl L0Sender for TrackingL0Sender {
    fn kind(&self) -> &TransportKind {
        self.inner.kind()
    }

    fn max_message(&self) -> usize {
        self.inner.max_message()
    }

    fn is_single_pipe(&self) -> bool {
        self.inner.is_single_pipe()
    }

    fn try_send(&self, lane: LaneClass, msg: Bytes) -> SendOutcome {
        self.inner.try_send(lane, msg)
    }

    fn close(&self, reason: &str) {
        {
            let mut guard = self.close_reason.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(if reason.is_empty() {
                    "closed".to_string()
                } else {
                    reason.to_string()
                });
            }
        }
        self.closed.store(true, Ordering::Release);
        self.inner.close(reason);
        self.closed_notify.notify_waiters();
    }
}

#[napi]
pub struct NativeHublinkByteStreamBridge {
    bridge: Arc<ChannelBridge>,
    sender: Arc<dyn L0Sender>,
    close_reason: Arc<Mutex<Option<String>>>,
    closed: Arc<AtomicBool>,
    closed_notify: Arc<Notify>,
    transport: Mutex<Option<L0Transport>>,
}

impl Drop for NativeHublinkByteStreamBridge {
    fn drop(&mut self) {
        self.bridge.end_inbound();
        self.sender.close("bridge_dropped");
    }
}

impl NativeHublinkByteStreamBridge {
    fn take_transport(&self) -> Result<L0Transport> {
        self.transport
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| {
                coded_error(
                    "bridge_already_attached",
                    "hublink byte-stream bridge already attached to a session",
                )
            })
    }
}

#[napi]
pub fn hublink_create_byte_stream_bridge(
    opts: NativeHublinkByteStreamBridgeOptions,
) -> Result<NativeHublinkByteStreamBridge> {
    let max_message = opts
        .max_message
        .map(|v| v as usize)
        .unwrap_or(MIN_MAX_MESSAGE);
    if max_message < MIN_MAX_MESSAGE {
        return Err(coded_error(
            "invalid_config",
            format!("maxMessage must be >= {MIN_MAX_MESSAGE}, got {max_message}"),
        ));
    }
    let high_water_mark = opts
        .high_water_mark
        .map(|v| (v as usize).max(1))
        .unwrap_or(BRIDGE_HIGH_WATER);
    let low_water_mark = opts
        .low_water_mark
        .map(|v| (v as usize).min(high_water_mark.saturating_sub(1)))
        .unwrap_or_else(|| BRIDGE_LOW_WATER.min(high_water_mark.saturating_sub(1)));
    let initial_bytes = opts
        .initial_bytes
        .map(|b| Bytes::copy_from_slice(b.as_ref()))
        .unwrap_or_default();

    let (bridge, io) = ChannelBridge::new_pair();
    let (reader, writer) = tokio::io::split(io);
    let bs_opts = ByteStreamOptions {
        kind: parse_transport_kind(&opts.kind),
        max_message,
        initial_bytes,
        high_water_mark,
        low_water_mark,
    };

    let raw_l0 =
        within_runtime_if_available(|| spawn_byte_stream_transport(reader, writer, bs_opts))
            .map_err(|e| hublink_error(e.into()))?;

    let close_reason = Arc::new(Mutex::new(None));
    let closed = Arc::new(AtomicBool::new(false));
    let closed_notify = Arc::new(Notify::new());
    let sender: Arc<dyn L0Sender> = Arc::new(TrackingL0Sender {
        inner: raw_l0.sender,
        close_reason: close_reason.clone(),
        closed: closed.clone(),
        closed_notify: closed_notify.clone(),
    });
    let l0 = L0Transport {
        sender: sender.clone(),
        events: raw_l0.events,
    };

    Ok(NativeHublinkByteStreamBridge {
        bridge: Arc::new(bridge),
        sender,
        close_reason,
        closed,
        closed_notify,
        transport: Mutex::new(Some(l0)),
    })
}

#[napi]
impl NativeHublinkByteStreamBridge {
    #[napi(getter)]
    pub fn close_reason(&self) -> Option<String> {
        self.close_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    #[napi]
    pub fn push_wire(&self, chunk: Uint8Array) -> bool {
        self.bridge.push_inbound(chunk.as_ref())
    }

    #[napi]
    pub async fn wait_inbound_writable(&self) {
        self.bridge.wait_inbound_writable().await;
    }

    #[napi]
    pub fn end_inbound(&self) {
        self.bridge.end_inbound();
    }

    #[napi]
    pub async fn pull_wire(&self) -> Option<Buffer> {
        self.bridge.pull_outbound().await.map(Buffer::from)
    }

    #[napi]
    pub async fn wait_closed(&self) -> String {
        loop {
            let notified = self.closed_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.closed.load(Ordering::Acquire) {
                return self
                    .close_reason
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone()
                    .unwrap_or_else(|| "closed".to_string());
            }
            notified.await;
        }
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.bridge.end_inbound();
        self.sender.close(reason.as_deref().unwrap_or("closed"));
    }
}

// ----------------------------------------------------------------------------
// Bridge Session Open / Accept Entry Points
// ----------------------------------------------------------------------------

#[cfg_attr(test, allow(dead_code))]
fn bridge_is_single_pipe(
    bridge: Either<&NativeHublinkMessageBridge, &NativeHublinkByteStreamBridge>,
) -> bool {
    match bridge {
        Either::A(msg) => msg.shared.single_pipe,
        Either::B(_) => true,
    }
}

#[cfg_attr(test, allow(dead_code))]
fn take_bridge_transport(
    bridge: Either<&NativeHublinkMessageBridge, &NativeHublinkByteStreamBridge>,
) -> Result<L0Transport> {
    match bridge {
        Either::A(msg) => msg.take_transport(),
        Either::B(bs) => bs.take_transport(),
    }
}

#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn hublink_open_client_on_bridge<'env>(
    env: &'env Env,
    bridge: Either<&NativeHublinkMessageBridge, &NativeHublinkByteStreamBridge>,
    client_opts: NativeHublinkClientOptions,
) -> Result<PromiseRaw<'env, NativeHublinkSession>> {
    // Validate options BEFORE detaching transport / spawning inbound forwarder.
    let single_pipe = bridge_is_single_pipe(bridge);
    let opts = build_client_session_options(
        client_opts.hello,
        client_opts.static_private_key.as_ref(),
        client_opts.static_public_key.as_ref(),
        client_opts.server_static_pub_key.as_ref(),
        client_opts.handshake_timeout_ms,
        client_opts.mux,
        single_pipe,
    )?;
    let l0 = take_bridge_transport(bridge)?;

    env.spawn_future(async move {
        let session = open_client_session(l0, opts).await.map_err(hublink_error)?;
        Ok(NativeHublinkSession::from_session(session))
    })
}

type BridgeSessionRx = Arc<
    tokio::sync::Mutex<
        Option<oneshot::Receiver<std::result::Result<HublinkSession, HublinkError>>>,
    >,
>;

#[napi]
pub struct NativeHublinkServerAcceptor {
    lookup_rx: Arc<tokio::sync::Mutex<Option<oneshot::Receiver<PendingLookup>>>>,
    session_rx: BridgeSessionRx,
}

#[cfg_attr(test, allow(dead_code))]
#[napi]
pub fn hublink_accept_server_on_bridge(
    bridge: Either<&NativeHublinkMessageBridge, &NativeHublinkByteStreamBridge>,
    server_opts: NativeHublinkServerOptions,
) -> Result<NativeHublinkServerAcceptor> {
    // Validate options BEFORE detaching transport / spawning inbound forwarder.
    let single_pipe = bridge_is_single_pipe(bridge);
    let opts = build_server_session_options(
        server_opts.hello,
        server_opts.static_private_key.as_ref(),
        server_opts.static_public_key.as_ref(),
        server_opts.handshake_timeout_ms,
        server_opts.reject_close_delay_ms,
        server_opts.mux,
        single_pipe,
    )?;
    let l0 = take_bridge_transport(bridge)?;

    let (lookup_tx, lookup_rx) = oneshot::channel::<PendingLookup>();
    let (session_tx, session_rx) = oneshot::channel();

    within_runtime_if_available(|| {
        tokio::spawn(async move {
            let res = accept_server_session(l0, opts, move |pubkey, hello| async move {
                let (reply_tx, reply_rx) = oneshot::channel();
                if lookup_tx.send((pubkey, hello, reply_tx)).is_err() {
                    return Err("device lookup listener dropped".to_string());
                }
                reply_rx
                    .await
                    .map_err(|_| "device lookup request dropped".to_string())?
            })
            .await;
            let _ = session_tx.send(res);
        });
    });

    Ok(NativeHublinkServerAcceptor {
        lookup_rx: Arc::new(tokio::sync::Mutex::new(Some(lookup_rx))),
        session_rx: Arc::new(tokio::sync::Mutex::new(Some(session_rx))),
    })
}

#[napi]
impl NativeHublinkServerAcceptor {
    #[napi]
    pub async fn next_device_lookup(&self) -> Option<NativeDeviceLookupRequest> {
        let rx = {
            let mut guard = self.lookup_rx.lock().await;
            guard.take()?
        };
        let (pubkey, hello, reply) = rx.await.ok()?;
        Some(NativeDeviceLookupRequest::new(pubkey, hello, reply))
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
            .map_err(|_| coded_error("session_closed", "bridge accept loop terminated"))?
            .map_err(hublink_error)?;
        Ok(NativeHublinkSession::from_session(session))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use net_hublink::{
        decode_frame, encode_frame, encode_length_prefixed, flags, FrameType, VersionRange,
    };

    fn make_stdio_inner(
        role: Role,
        max_stream_recv: usize,
        max_session_recv: usize,
    ) -> StdioL1Inner {
        let mut mux_opts = MuxOptions::new(role, true);
        mux_opts.max_frame_bytes = MAX_WIRE_FRAME;
        mux_opts.initial_stream_window = 64 * 1024;
        mux_opts.bulk_stream_window = 64 * 1024;
        mux_opts.max_stream_recv_bytes = max_stream_recv;
        mux_opts.max_session_recv_bytes = max_session_recv;
        mux_opts.single_pipe_bulk_burst = 1;
        let pause_ceiling = mux_opts
            .max_session_recv_bytes
            .min(mux_opts.max_stream_recv_bytes);
        let framer = ByteStreamFramer::new(MAX_WIRE_FRAME.max(MIN_MAX_MESSAGE)).unwrap();
        let (engine, mux, incoming_streams, session_messages) = MuxEngine::new(mux_opts).unwrap();
        StdioL1Inner {
            engine,
            mux,
            framer,
            max_wire: MAX_WIRE_FRAME,
            incoming_streams,
            session_messages,
            streams: HashMap::new(),
            dirty_streams: Vec::new(),
            retire_candidates: Vec::new(),
            inbound_pause_high: (pause_ceiling / 2).max(1),
            inbound_pause_low: pause_ceiling / 4,
            inbound_paused: false,
            writable: true,
            close_delivered: false,
        }
    }

    fn feed_wire(inner: &mut StdioL1Inner, wire: &[u8]) {
        let mut frames = Vec::new();
        inner.framer.push(wire, |m| frames.push(m)).unwrap();
        for f in frames {
            let sid = if f.len() >= FRAME_HEADER_LEN {
                u32::from_be_bytes([f[2], f[3], f[4], f[5]])
            } else {
                0
            };
            inner.engine.handle_incoming(LaneClass::Control, f, true);
            if sid != 0 {
                inner.mark_dirty(sid);
            }
        }
    }

    #[test]
    fn stdio_push_wire_does_not_eagerly_pop_or_emit_premature_credit_when_paused() {
        let mut client = make_stdio_inner(Role::Initiator, 512 * 1024, 1024 * 1024);
        let mut server = make_stdio_inner(Role::Responder, 512 * 1024, 1024 * 1024);

        let st = client
            .mux
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Channel,
                lanes: None,
                payload: Bytes::from_static(b"hi"),
                fin: false,
            })
            .unwrap();
        let sid = st.id();
        for i in 0..4u8 {
            assert!(st.try_send(
                Bytes::from(vec![i; 16 * 1024]),
                StreamSendOptions::default()
            ));
        }
        client.streams.insert(
            sid,
            StdioStreamEntry {
                stream: st,
                attached: false,
                dirty: false,
                retire_pending: false,
            },
        );

        let mut wire_all = Vec::new();
        while let Some(buf) = {
            let out = client.drain_outbound(true);
            out.outbound_wire
        } {
            wire_all.extend_from_slice(&buf);
        }

        // Feed OPEN + 4x 16 KiB DATA (64 KiB total == full initial window) in one chunk.
        feed_wire(&mut server, &wire_all);
        let inbound = server.drain_inbound();
        assert_eq!(inbound.new_streams.len(), 1);
        assert_eq!(inbound.readable_stream_ids, vec![sid]);
        // Before any stream_try_recv, ZERO CREDIT frames may be emitted!
        assert!(
            server.drain_outbound(true).outbound_wire.is_none(),
            "push_wire must not eagerly pop messages or emit premature L1 CREDIT frames"
        );

        // Attach stream, pop ONLY message 0 (16 KiB), then pause immediately!
        let entry = server.streams.get_mut(&sid).unwrap();
        entry.attached = true;
        entry.stream.control_handle().attach();
        let ev0 = entry.stream.try_recv().unwrap();
        assert!(matches!(ev0, StreamEvent::Message(_)));
        entry.stream.pause(None);
        // Next try_recv MUST return None while paused!
        assert!(entry.stream.try_recv().is_none());
        // Remaining 3x 16 KiB = 48 KiB must still be buffered; any CREDIT emitted
        // may cover ONLY the 16 KiB actually consumed (cumulative 80 KiB), NEVER
        // the 48 KiB held while paused (which old eager drain credited to 128 KiB)!
        assert_eq!(entry.stream.recv_buffered_bytes(), 48 * 1024);
        if let Some(credit_wire) = server.drain_outbound(true).outbound_wire {
            let mut framer = ByteStreamFramer::new(MIN_MAX_MESSAGE).unwrap();
            let mut credits = Vec::new();
            framer
                .push(&credit_wire, |f| {
                    let dec = decode_frame(f).unwrap();
                    if dec.frame_type == FrameType::Credit {
                        credits.push(net_hublink::decode_credit_payload(&dec.payload).unwrap());
                    }
                })
                .unwrap();
            assert_eq!(credits, vec![(64 + 16) * 1024]);
        }

        // Resume and drain remaining 3 messages -> NOW CREDIT advances to full 128 KiB!
        let entry = server.streams.get_mut(&sid).unwrap();
        entry.stream.resume();
        let mut count = 0;
        while let Some(StreamEvent::Message(_)) = entry.stream.try_recv() {
            count += 1;
        }
        assert_eq!(count, 3);
        let out_after_resume = server.drain_outbound(true);
        let credit_wire = out_after_resume
            .outbound_wire
            .expect("CREDIT emitted after consuming buffered messages");
        let mut framer = ByteStreamFramer::new(MIN_MAX_MESSAGE).unwrap();
        let mut credits = Vec::new();
        framer
            .push(&credit_wire, |f| {
                let dec = decode_frame(f).unwrap();
                if dec.frame_type == FrameType::Credit {
                    credits.push(net_hublink::decode_credit_payload(&dec.payload).unwrap());
                }
            })
            .unwrap();
        assert_eq!(credits.last().copied(), Some(128 * 1024));
    }

    #[test]
    fn stdio_outbound_coalesces_up_to_256kib_and_sets_yield_bulk() {
        let mut client = make_stdio_inner(Role::Initiator, 4 << 20, 8 << 20);
        // Queue 10 control session messages of 40 KiB each (~400 KiB total) ->
        // first drain coalesces into ONE buffer >= 256 KiB with yield_bulk = true.
        for i in 0..10u8 {
            client
                .mux
                .send_session_message(&vec![i; 40 * 1024])
                .unwrap();
        }
        let first = client.drain_outbound(true);
        let buf1 = first.outbound_wire.expect("first coalesced buffer");
        assert!(buf1.len() >= STDIO_OUTBOUND_MAX_BYTES);
        assert!(first.yield_bulk);

        let second = client.drain_outbound(true);
        let buf2 = second.outbound_wire.expect("remaining coalesced buffer");
        assert!(!buf2.is_empty());
        assert!(!second.yield_bulk);
    }

    #[test]
    fn stdio_inbound_pause_hysteresis_half_and_quarter_ceiling() {
        // ceiling = 64 KiB -> pause at >= 32 KiB, resume at <= 16 KiB.
        let mut server = make_stdio_inner(Role::Responder, 64 * 1024, 128 * 1024);
        let open_frame = encode_frame(
            FrameType::Open,
            0,
            1,
            net_hublink::encode_open_aux(StreamKind::Channel, StreamKind::Channel.default_lanes()),
            b"",
        )
        .unwrap();
        let data_20k = encode_frame(FrameType::Data, 0, 1, 0, &vec![1u8; 20 * 1024]).unwrap();
        let data_15k = encode_frame(FrameType::Data, 0, 1, 0, &vec![2u8; 15 * 1024]).unwrap();

        let mut chunk1 = Vec::new();
        chunk1.extend_from_slice(&encode_length_prefixed(&open_frame, None).unwrap());
        chunk1.extend_from_slice(&encode_length_prefixed(&data_20k, None).unwrap());
        feed_wire(&mut server, &chunk1);
        let in1 = server.drain_inbound();
        assert!(!in1.should_pause_inbound); // 20 KiB < 32 KiB

        // Pause stream 1 and push another 15 KiB -> 35 KiB >= 32 KiB -> peek true!
        server.streams.get_mut(&1).unwrap().attached = true;
        server.streams.get(&1).unwrap().stream.pause(None);
        feed_wire(
            &mut server,
            &encode_length_prefixed(&data_15k, None).unwrap(),
        );
        let in2 = server.drain_inbound();
        assert!(in2.should_pause_inbound);
        // Latch only updates when update_inbound_pause() runs after JS drains readable streams.
        assert!(server.update_inbound_pause());

        // Resume and pop only the 20 KiB message -> 15 KiB remaining <= 16 KiB -> unpause!
        let entry = server.streams.get_mut(&1).unwrap();
        entry.stream.resume();
        let _ = entry.stream.try_recv().unwrap();
        assert!(!server.update_inbound_pause());

        // Post-drain latch regression (#230 P2 #6): paused stream 1 holds 20 KiB (between
        // low=16 KiB and high=32 KiB); active unpaused stream 2 transiently pushes session
        // recv to 36 KiB >= 32 KiB, JS drains stream 2 back to 20 KiB -> must NOT latch true!
        let open2 = encode_frame(
            FrameType::Open,
            0,
            3,
            net_hublink::encode_open_aux(StreamKind::Channel, StreamKind::Channel.default_lanes()),
            b"",
        )
        .unwrap();
        let data_s2_16k = encode_frame(FrameType::Data, 0, 3, 0, &vec![3u8; 16 * 1024]).unwrap();
        let mut s1_20k = make_stdio_inner(Role::Responder, 64 * 1024, 128 * 1024);
        feed_wire(&mut s1_20k, &chunk1);
        let _ = s1_20k.drain_inbound();
        s1_20k.streams.get_mut(&1).unwrap().attached = true;
        s1_20k.streams.get(&1).unwrap().stream.pause(None);
        assert!(!s1_20k.update_inbound_pause()); // 20 KiB < 32 KiB

        let mut chunk2 = Vec::new();
        chunk2.extend_from_slice(&encode_length_prefixed(&open2, None).unwrap());
        chunk2.extend_from_slice(&encode_length_prefixed(&data_s2_16k, None).unwrap());
        feed_wire(&mut s1_20k, &chunk2);
        let in_burst = s1_20k.drain_inbound();
        assert!(in_burst.should_pause_inbound); // transient peek: 36 KiB >= 32 KiB
                                                // JS drains active stream 2 immediately before calling should_pause_inbound getter:
        let s2_entry = s1_20k.streams.get_mut(&3).unwrap();
        s2_entry.attached = true;
        s2_entry.stream.control_handle().attach();
        assert!(matches!(
            s2_entry.stream.try_recv(),
            Some(StreamEvent::Message(_))
        ));
        // Post-drain bytes = 20 KiB (< high=32 KiB) -> MUST remain unpaused!
        assert!(!s1_20k.update_inbound_pause());
    }

    #[tokio::test]
    async fn message_bridge_close_from_js_preserves_trailing_frames_and_bounds_inbound() {
        // 1. Trailing frames strictly precede L0Event::Closed when close_from_js runs mid-burst (#230 P1 #3).
        for _iter in 0..16 {
            let bridge = hublink_create_message_bridge(NativeHublinkMessageBridgeOptions {
                kind: "wss".to_string(),
                max_message: Some(MIN_MAX_MESSAGE as u32),
                single_pipe: Some(true),
                high_water_mark: Some(1024 * 1024),
                low_water_mark: Some(256 * 1024),
            })
            .unwrap();
            let mut l0 = bridge.take_transport().unwrap();
            let total = 150usize;
            for i in 0..total {
                assert!(bridge
                    .shared
                    .push_inbound(LaneClass::Control, &(i as u32).to_be_bytes()));
            }
            bridge.shared.close_from_js("peer_eof");

            let mut received = Vec::with_capacity(total);
            let mut closed_reason = None;
            while let Some(ev) = tokio::time::timeout(Duration::from_secs(2), l0.events.recv())
                .await
                .unwrap()
            {
                match ev {
                    L0Event::Message { payload, .. } => {
                        let n = u32::from_be_bytes(payload.as_ref().try_into().unwrap()) as usize;
                        received.push(n);
                    }
                    L0Event::Closed { reason } => {
                        closed_reason = Some(reason);
                        break;
                    }
                    L0Event::Drain { .. } => {}
                }
            }
            assert_eq!(received, (0..total).collect::<Vec<_>>());
            assert_eq!(closed_reason.as_deref(), Some("peer_eof"));
        }

        // 2. Bounded Mode A inbound backpressure across in_q + event_tx (#230 P2 #5).
        let bridge = hublink_create_message_bridge(NativeHublinkMessageBridgeOptions {
            kind: "wss".to_string(),
            max_message: Some(MIN_MAX_MESSAGE as u32),
            single_pipe: Some(true),
            high_water_mark: Some(64 * 1024),
            low_water_mark: Some(16 * 1024),
        })
        .unwrap();
        let mut l0 = bridge.take_transport().unwrap();
        let chunk = vec![0x42u8; 16 * 1024];
        // Push 4x 16 KiB = 64 KiB without polling event_rx (simulates slow lookupDevice).
        assert!(bridge.shared.push_inbound(LaneClass::Control, &chunk)); // 16 KiB
        assert!(bridge.shared.push_inbound(LaneClass::Control, &chunk)); // 32 KiB
        assert!(bridge.shared.push_inbound(LaneClass::Control, &chunk)); // 48 KiB
                                                                         // Yield so spawn_inbound_forwarder runs and moves frames into event_tx.
        tokio::task::yield_now().await;
        assert!(!bridge.shared.push_inbound(LaneClass::Control, &chunk)); // 64 KiB >= HWM!

        // wait_inbound_writable must stay parked while event_rx has not consumed frames.
        let waiter = tokio::spawn({
            let shared = bridge.shared.clone();
            async move {
                shared.wait_inbound_writable().await;
            }
        });
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());

        // Drain 3x 16 KiB from event_rx -> remaining 16 KiB <= LWM -> waiter resolves!
        for _ in 0..3 {
            let ev = tokio::time::timeout(Duration::from_secs(2), l0.events.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(matches!(ev, L0Event::Message { .. }));
        }
        tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .unwrap()
            .unwrap();

        // 3. Hard overflow closes bridge if caller ignores push_inbound() == false.
        let mut closed = false;
        for _ in 0..16 {
            let _ = bridge.shared.push_inbound(LaneClass::Control, &chunk);
            if bridge.close_reason().as_deref() == Some("inbound_overflow") {
                closed = true;
                break;
            }
        }
        assert!(closed, "expected inbound_overflow close on unbounded flood");
    }

    #[tokio::test]
    async fn byte_stream_bridge_close_unblocks_stalled_writer_and_wait_closed() {
        let bs = hublink_create_byte_stream_bridge(NativeHublinkByteStreamBridgeOptions {
            kind: "socket".to_string(),
            max_message: Some(MIN_MAX_MESSAGE as u32),
            initial_bytes: None,
            high_water_mark: Some(128 * 1024),
            low_water_mark: Some(32 * 1024),
        })
        .unwrap();
        let l0 = bs.take_transport().unwrap();
        // Saturate ChannelIo outbound (> 2 MiB) without ever calling pull_wire().
        let block = Bytes::from(vec![0xaa; 64 * 1024]);
        for _ in 0..64 {
            let _ = l0.sender.try_send(LaneClass::Control, block.clone());
        }
        tokio::task::yield_now().await;

        let wait_closed = tokio::spawn({
            let closed = bs.closed.clone();
            let notify = bs.closed_notify.clone();
            let reason = bs.close_reason.clone();
            async move {
                loop {
                    let n = notify.notified();
                    tokio::pin!(n);
                    n.as_mut().enable();
                    if closed.load(Ordering::Acquire) {
                        return reason.lock().unwrap().clone().unwrap_or_default();
                    }
                    n.await;
                }
            }
        });

        l0.sender.close("device_revoked");
        let got_reason = tokio::time::timeout(Duration::from_secs(2), wait_closed)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(got_reason, "device_revoked");

        // Draining pull_outbound must reach None promptly (writer task called shutdown).
        tokio::time::timeout(Duration::from_secs(2), async {
            while bs.bridge.pull_outbound().await.is_some() {}
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn message_bridge_and_byte_stream_bridge_complete_noise_ik_and_reject_flush() {
        let server_kp = X25519KeyPair::generate();
        let client_kp = X25519KeyPair::generate();
        let hello = Hello {
            proto: VersionRange { min: 1, max: 1 },
            api: VersionRange { min: 1, max: 1 },
            caps: vec!["forward.stream".to_string()],
            build: "rust-test".to_string(),
        };

        // 1. Mode A (MessageBridge) <-> Mode A (MessageBridge): full Noise IK + bulk transfer
        let c_bridge = hublink_create_message_bridge(NativeHublinkMessageBridgeOptions {
            kind: "wss".to_string(),
            max_message: Some(MIN_MAX_MESSAGE as u32),
            single_pipe: Some(true),
            high_water_mark: Some(128 * 1024),
            low_water_mark: Some(32 * 1024),
        })
        .unwrap();
        let s_bridge = hublink_create_message_bridge(NativeHublinkMessageBridgeOptions {
            kind: "wss".to_string(),
            max_message: Some(MIN_MAX_MESSAGE as u32),
            single_pipe: Some(true),
            high_water_mark: Some(128 * 1024),
            low_water_mark: Some(32 * 1024),
        })
        .unwrap();

        let c_l0 = c_bridge.take_transport().unwrap();
        let s_l0 = s_bridge.take_transport().unwrap();

        let c_shared = c_bridge.shared.clone();
        let s_shared = s_bridge.shared.clone();
        let pump_c2s = tokio::spawn(async move {
            while let Some(batch) = c_shared.pull_outbound().await {
                for msg in batch {
                    s_shared.push_inbound(LaneClass::Control, &msg);
                }
            }
            s_shared.close_from_js("eof");
        });
        let c_shared2 = c_bridge.shared.clone();
        let s_shared2 = s_bridge.shared.clone();
        let pump_s2c = tokio::spawn(async move {
            while let Some(batch) = s_shared2.pull_outbound().await {
                for msg in batch {
                    c_shared2.push_inbound(LaneClass::Control, &msg);
                }
            }
            c_shared2.close_from_js("eof");
        });

        let c_opts =
            ClientSessionOptions::new(hello.clone(), client_kp.clone(), server_kp.public_key);
        let s_opts = ServerSessionOptions::new(hello.clone(), server_kp.clone());
        let (c_res, s_res) = tokio::join!(
            open_client_session(c_l0, c_opts),
            accept_server_session(s_l0, s_opts, |_pk, _h| async {
                Ok(DeviceLookupResult::Ok {
                    device_id: "dev-1".to_string(),
                })
            })
        );
        let c_sess = c_res.unwrap();
        let mut s_sess = s_res.unwrap();
        assert_eq!(c_sess.verify_key, s_sess.verify_key);
        assert_eq!(c_sess.transport_kind, TransportKind::Wss);

        let cs = c_sess
            .open_stream(OpenStreamOptions {
                kind: StreamKind::Forward,
                lanes: None,
                payload: Bytes::from_static(b"fwd"),
                fin: false,
            })
            .unwrap();
        let mut ss = s_sess.incoming_streams.recv().await.unwrap();
        let payload = vec![0xab; 200 * 1024];
        cs.send(
            Bytes::from(payload.clone()),
            StreamSendOptions { fin: true, aux: 0 },
        )
        .await
        .unwrap();
        let got = match ss.recv().await.unwrap() {
            StreamEvent::Message(m) => m.data,
            other => panic!("expected message, got {other:?}"),
        };
        assert_eq!(got.as_ref(), payload.as_slice());

        c_sess.close("done");
        s_sess.close("done");
        let _ = tokio::time::timeout(Duration::from_secs(2), pump_c2s)
            .await
            .unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(2), pump_s2c)
            .await
            .unwrap();

        // 2. Mode B (ByteStreamBridge): server reject flushes encrypted HelloReject before close!
        let c_bs = hublink_create_byte_stream_bridge(NativeHublinkByteStreamBridgeOptions {
            kind: "socket".to_string(),
            max_message: Some(MIN_MAX_MESSAGE as u32),
            initial_bytes: None,
            high_water_mark: Some(128 * 1024),
            low_water_mark: Some(32 * 1024),
        })
        .unwrap();
        let s_bs = hublink_create_byte_stream_bridge(NativeHublinkByteStreamBridgeOptions {
            kind: "socket".to_string(),
            max_message: Some(MIN_MAX_MESSAGE as u32),
            initial_bytes: None,
            high_water_mark: Some(128 * 1024),
            low_water_mark: Some(32 * 1024),
        })
        .unwrap();

        let c_l0 = c_bs.take_transport().unwrap();
        let s_l0 = s_bs.take_transport().unwrap();
        let cb = c_bs.bridge.clone();
        let sb = s_bs.bridge.clone();
        let bs_c2s = tokio::spawn(async move {
            while let Some(wire) = cb.pull_outbound().await {
                sb.push_inbound(&wire);
            }
            sb.end_inbound();
        });
        let cb2 = c_bs.bridge.clone();
        let sb2 = s_bs.bridge.clone();
        let bs_s2c = tokio::spawn(async move {
            while let Some(wire) = sb2.pull_outbound().await {
                cb2.push_inbound(&wire);
            }
            cb2.end_inbound();
        });

        let c_opts = ClientSessionOptions::new(hello.clone(), client_kp, server_kp.public_key);
        let mut s_opts = ServerSessionOptions::new(hello, server_kp);
        s_opts.reject_close_delay = Duration::from_millis(200);
        let (c_rej, s_rej) = tokio::join!(
            open_client_session(c_l0, c_opts),
            accept_server_session(s_l0, s_opts, |_pk, _h| async {
                Ok(DeviceLookupResult::Revoked)
            })
        );
        match c_rej {
            Err(HublinkError::Handshake(hs)) => {
                assert_eq!(hs.code.as_str(), "device_revoked");
            }
            Ok(_) => panic!("expected handshake rejection"),
            Err(e) => panic!("unexpected error: {e}"),
        }
        match s_rej {
            Err(HublinkError::Handshake(hs)) => {
                assert_eq!(hs.code.as_str(), "device_revoked");
            }
            Ok(_) => panic!("expected handshake rejection"),
            Err(e) => panic!("unexpected error: {e}"),
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), bs_c2s)
            .await
            .unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(2), bs_s2c)
            .await
            .unwrap();
        // Verify flags::FIN unused import lint clean
        let _ = flags::FIN;
    }
}
