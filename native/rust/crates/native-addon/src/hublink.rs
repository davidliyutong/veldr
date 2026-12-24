use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use napi::bindgen_prelude::{within_runtime_if_available, Buffer, Uint8Array};
use napi::Result;
use napi_derive::napi;
use net_hublink::{
    bridge_control_bypass, encode_length_prefixed, ByteStreamFramer, CancelCode, Hello,
    HublinkSession, LaneClass, Multiplexer, MuxEngine, MuxOptions, MuxStream, MuxStreamHandle,
    OpenStreamOptions, PollOutbound, Role, SessionMode, StreamEvent, StreamKind, StreamLanes,
    StreamSendOptions, TransportKind, VersionRange, MAX_WIRE_FRAME,
};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::error::{coded_error, hublink_error};
use crate::splice::{register_splice_handle, unregister_splice_handle, SpliceEndpoint};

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
    incoming_streams: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<MuxStream>>>,
    session_messages: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<Bytes>>>,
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
        unregister_splice_handle(self.splice_handle);
        // If prepareSplice() was called and the handle was dropped without being
        // consumed by spliceStreams(), cancel the active stream so it cannot leak.
        if self.state.splice_cancel.is_cancelled() {
            let still_held = self
                .state
                .stream
                .try_lock()
                .map(|g| g.is_some())
                .unwrap_or(true);
            if still_held {
                self.state
                    .control
                    .cancel(CancelCode::Cancelled, "splice_abandoned");
            }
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

    #[napi]
    pub fn cancel_idle_wait(&self) {
        self.state.idle_cancel.cancel();
    }

    /// Waits ONLY for cancellation or a pure remote FIN with zero buffered
    /// messages until `cancel_idle_wait()` (called when `onMessage()` attaches
    /// or `spliceStreams()` takes ownership).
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

    #[napi]
    pub async fn recv(&self) -> Option<NativeStreamEvent> {
        let mut guard = self.state.stream.lock().await;
        let stream = guard.as_mut()?;
        tokio::select! {
            biased;
            _ = self.state.splice_cancel.cancelled() => None,
            ev = stream.recv() => ev.map(convert_stream_event),
        }
    }
}

// ============================================================================
// Stage 2B-2: Synchronous L1-only Rust Stdio Mux (zero Tokio hop overhead!)
// ============================================================================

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

#[napi(object)]
pub struct NativeStdioStreamEvent {
    pub stream_id: u32,
    pub event: NativeStreamEvent,
}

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
pub struct NativeStdioOpenResult {
    pub stream: NativeStdioStreamInfo,
    pub batch: NativeStdioBatch,
}

#[napi(object)]
pub struct NativeStdioTrySendResult {
    pub ok: bool,
    pub batch: NativeStdioBatch,
}

struct StdioStreamEntry {
    stream: MuxStream,
    attached: bool,
}

struct StdioL1Inner {
    engine: MuxEngine,
    mux: Multiplexer,
    framer: ByteStreamFramer,
    max_wire: usize,
    incoming_streams: mpsc::UnboundedReceiver<MuxStream>,
    session_messages: mpsc::UnboundedReceiver<Bytes>,
    streams: HashMap<u32, StdioStreamEntry>,
    writable: bool,
    close_delivered: bool,
}

impl StdioL1Inner {
    fn drain_batch(&mut self, reset_burst: bool) -> NativeStdioBatch {
        if reset_burst {
            self.engine.reset_bulk_burst();
        }
        let mut session_messages = Vec::new();
        while let Ok(m) = self.session_messages.try_recv() {
            session_messages.push(Buffer::from(m.to_vec()));
        }

        let mut new_streams = Vec::new();
        while let Ok(st) = self.incoming_streams.try_recv() {
            let info = NativeStdioStreamInfo {
                id: st.id(),
                kind: stream_kind_str(st.kind()).to_string(),
                send_lane: st.send_lane().as_str().to_string(),
                recv_lane: st.recv_lane().as_str().to_string(),
                open_payload: Buffer::from(st.open_payload().to_vec()),
            };
            self.streams.insert(
                st.id(),
                StdioStreamEntry {
                    stream: st,
                    attached: false,
                },
            );
            new_streams.push(info);
        }

        let mut stream_events = Vec::new();
        let mut retired_stream_ids = Vec::new();
        let mut ids: Vec<u32> = self.streams.keys().copied().collect();
        ids.sort_unstable();
        for id in ids {
            if let Some(entry) = self.streams.get_mut(&id) {
                loop {
                    let ev = if entry.attached {
                        entry.stream.try_recv()
                    } else {
                        entry.stream.try_recv_terminal_unattached()
                    };
                    let Some(event) = ev else {
                        break;
                    };
                    let is_term = matches!(event, StreamEvent::Cancelled { .. } | StreamEvent::End);
                    stream_events.push(NativeStdioStreamEvent {
                        stream_id: id,
                        event: convert_stream_event(event),
                    });
                    if is_term {
                        break;
                    }
                }
                if entry.stream.is_closed() && entry.stream.is_terminal_delivered() {
                    retired_stream_ids.push(id);
                }
            }
        }
        for &id in &retired_stream_ids {
            self.streams.remove(&id);
        }

        let mut outbound_wire = Vec::new();
        let mut yield_bulk = false;
        while self.writable && !self.engine.is_closed() {
            match self.engine.poll_outbound([true, true, true]) {
                PollOutbound::None => break,
                PollOutbound::YieldBulk => {
                    yield_bulk = true;
                    break;
                }
                PollOutbound::Frame { frame, commit, .. } => {
                    match encode_length_prefixed(&frame, Some(self.max_wire)) {
                        Ok(wire) => {
                            if let Some(c) = commit {
                                self.engine.commit_frame(c);
                            }
                            outbound_wire.push(Buffer::from(wire.to_vec()));
                        }
                        Err(err) => {
                            let reason = err.to_string();
                            if let Some(c) = commit {
                                self.engine.fail_frame(c, &reason);
                            }
                            self.engine.on_transport_closed(&reason);
                            break;
                        }
                    }
                }
            }
        }

        // Retire any stream whose local FIN just finished closing a previously
        // remote-ended stream so neither Rust nor JS retains dead entries.
        let post_retired: Vec<u32> = self
            .streams
            .iter()
            .filter_map(|(&id, entry)| {
                (entry.stream.is_closed() && entry.stream.is_terminal_delivered()).then_some(id)
            })
            .collect();
        for id in post_retired {
            self.streams.remove(&id);
            retired_stream_ids.push(id);
        }

        let closed_reason = if self.engine.is_closed() && !self.close_delivered {
            self.close_delivered = true;
            // Drain any remaining cancellation events caused by transport close.
            let mut rem_ids: Vec<u32> = self.streams.keys().copied().collect();
            rem_ids.sort_unstable();
            for id in rem_ids {
                if let Some(mut entry) = self.streams.remove(&id) {
                    while let Some(ev) = entry.stream.try_recv() {
                        stream_events.push(NativeStdioStreamEvent {
                            stream_id: id,
                            event: convert_stream_event(ev),
                        });
                    }
                    retired_stream_ids.push(id);
                }
            }
            Some(
                self.engine
                    .close_reason()
                    .unwrap_or_else(|| "closed".to_string()),
            )
        } else {
            None
        };

        NativeStdioBatch {
            outbound_wire,
            yield_bulk,
            session_messages,
            new_streams,
            stream_events,
            retired_stream_ids,
            closed_reason,
        }
    }
}

/// Synchronous L1-only Rust hublink multiplexer for local desktop `stdio`
/// IPC (`backend/hosts/desktop/mux.ts`, Stage 2B-2), preserving
/// `maxFrameBytes = 65535` and `singlePipeBulkBurst = 1` with zero Tokio hops.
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
        let framer_max = max_wire.max(net_hublink::MIN_MAX_MESSAGE);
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

    #[napi]
    pub fn stats(&self) -> NativeMuxStats {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        convert_stats(inner.mux.stats())
    }

    #[napi]
    pub fn set_writable(&self, writable: bool) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.writable = writable;
        inner.drain_batch(writable)
    }

    #[napi]
    pub fn push_wire(&self, chunk: Uint8Array) -> NativeStdioBatch {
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
                        inner
                            .engine
                            .handle_incoming(LaneClass::Control, frame, true);
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    inner.engine.on_transport_closed(&msg);
                }
            }
        }
        inner.drain_batch(true)
    }

    #[napi]
    pub fn flush_outbound(&self) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.drain_batch(true)
    }

    #[napi]
    pub fn send_session_message(&self, data: Uint8Array) -> Result<NativeStdioBatch> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .mux
            .send_session_message(data.as_ref())
            .map_err(hublink_error)?;
        Ok(inner.drain_batch(true))
    }

    #[napi]
    pub fn open_stream(
        &self,
        kind: String,
        payload: Uint8Array,
        fin: Option<bool>,
    ) -> Result<NativeStdioOpenResult> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let st = inner
            .mux
            .open_stream(OpenStreamOptions {
                kind: parse_stream_kind(Some(&kind))?,
                lanes: None,
                payload: Bytes::copy_from_slice(payload.as_ref()),
                fin: fin.unwrap_or(false),
            })
            .map_err(hublink_error)?;
        let info = NativeStdioStreamInfo {
            id: st.id(),
            kind: stream_kind_str(st.kind()).to_string(),
            send_lane: st.send_lane().as_str().to_string(),
            recv_lane: st.recv_lane().as_str().to_string(),
            open_payload: Buffer::from(st.open_payload().to_vec()),
        };
        inner.streams.insert(
            st.id(),
            StdioStreamEntry {
                stream: st,
                attached: false,
            },
        );
        let batch = inner.drain_batch(true);
        Ok(NativeStdioOpenResult {
            stream: info,
            batch,
        })
    }

    #[napi]
    pub fn stream_attach(&self, stream_id: u32) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get_mut(&stream_id) {
            entry.attached = true;
        }
        inner.drain_batch(true)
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
        let ok = inner
            .streams
            .get(&stream_id)
            .map(|e| {
                e.stream.try_send(
                    Bytes::copy_from_slice(data.as_ref()),
                    StreamSendOptions {
                        fin: fin.unwrap_or(false),
                        aux: aux.unwrap_or(0),
                    },
                )
            })
            .unwrap_or(false);
        let batch = inner.drain_batch(true);
        NativeStdioTrySendResult { ok, batch }
    }

    #[napi]
    pub fn stream_end(&self, stream_id: u32) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry.stream.end();
        }
        inner.drain_batch(true)
    }

    #[napi]
    pub fn stream_cancel(
        &self,
        stream_id: u32,
        code: Option<u32>,
        reason: Option<String>,
    ) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry
                .stream
                .cancel(cancel_code_from_u32(code), reason.as_deref().unwrap_or(""));
        }
        inner.drain_batch(true)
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
    pub fn stream_resume(&self, stream_id: u32) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.streams.get(&stream_id) {
            entry.stream.resume();
        }
        inner.drain_batch(true)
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
    pub fn on_transport_closed(&self, reason: Option<String>) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .engine
            .on_transport_closed(reason.as_deref().unwrap_or("closed"));
        inner.drain_batch(true)
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) -> NativeStdioBatch {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let r = reason.as_deref().unwrap_or("closed");
        inner.mux.close(r);
        inner.engine.on_transport_closed(r);
        inner.drain_batch(true)
    }
}
