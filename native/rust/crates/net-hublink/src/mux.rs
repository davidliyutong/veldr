//! L1 3-lane multiplexer (`MuxEngine` sans-IO core + async `Multiplexer` handle
//! & transport drivers supporting both Noise-encrypted L2 and unencrypted L1-only modes).

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use tokio::sync::{mpsc, oneshot, watch, Notify, OwnedSemaphorePermit, Semaphore};

use crate::error::{FrameCodecError, HublinkError};
use crate::frame::{
    concat_chunks, decode_cancel_reason, decode_credit_payload, decode_frame,
    decode_goaway_payload, decode_open_aux, encode_cancel_reason, encode_credit_payload,
    encode_frame, encode_goaway_payload, encode_open_aux, flags, fragment_message, CancelCode,
    DecodedFrame, FrameType, StreamKind, StreamLanes, FRAME_HEADER_LEN, MAX_MESSAGE_BYTES,
    MAX_PLAINTEXT_FRAME,
};
use crate::noise::{PerLaneCiphers, Role};
use crate::stream::{BypassPredicate, InboundMessage, MuxStream, OpenStreamOptions, StreamEvent};
use crate::transport::{
    BoundedLaneQueue, L0Event, L0Transport, LaneClass, SendOutcome, MAX_PENDING_MESSAGES,
};

pub const DEFAULT_INITIAL_STREAM_WINDOW: usize = 1024 * 1024; // 1 MiB
pub const DEFAULT_BULK_STREAM_WINDOW: usize = 4 * 1024 * 1024; // 4 MiB
pub const DEFAULT_MAX_STREAM_RECV_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
pub const DEFAULT_MAX_SESSION_REASSEMBLY_BYTES: usize = 32 * 1024 * 1024; // 32 MiB
pub const DEFAULT_MAX_SESSION_RECV_BYTES: usize = 64 * 1024 * 1024; // 64 MiB
pub const DEFAULT_MAX_CONCURRENT_STREAMS: usize = 1024;
pub const DEFAULT_MAX_OUT_OF_ORDER_IDS: usize = 65_536;
pub const DEFAULT_SINGLE_PIPE_BULK_BURST: usize = 2;

/// Memory a queued message costs besides its payload (queue slot, `Bytes`
/// bookkeeping, frame header and allocator rounding). Flow credit counts payload
/// bytes only, so without this charge empty messages would be free to queue.
pub const QUEUED_MESSAGE_OVERHEAD: usize = 128;

/// Configuration for the L1 Multiplexer.
#[derive(Debug, Clone)]
pub struct MuxOptions {
    pub role: Role,
    pub single_pipe: bool,
    pub max_frame_bytes: usize,
    pub max_message_bytes: usize,
    pub initial_stream_window: usize,
    pub bulk_stream_window: usize,
    pub max_stream_recv_bytes: usize,
    pub max_session_recv_bytes: usize,
    pub max_session_reassembly_bytes: usize,
    pub max_concurrent_streams: usize,
    pub single_pipe_bulk_burst: usize,
    /// Whether inbound streams are accepted. Set false if no handler consumes them
    /// (matches `mux.ts` `no stream handler` REFUSED check).
    pub accept_incoming_streams: bool,
}

impl MuxOptions {
    pub fn new(role: Role, single_pipe: bool) -> Self {
        Self {
            role,
            single_pipe,
            max_frame_bytes: MAX_PLAINTEXT_FRAME,
            max_message_bytes: MAX_MESSAGE_BYTES,
            initial_stream_window: DEFAULT_INITIAL_STREAM_WINDOW,
            bulk_stream_window: DEFAULT_BULK_STREAM_WINDOW,
            max_stream_recv_bytes: DEFAULT_MAX_STREAM_RECV_BYTES,
            max_session_recv_bytes: DEFAULT_MAX_SESSION_RECV_BYTES,
            max_session_reassembly_bytes: DEFAULT_MAX_SESSION_REASSEMBLY_BYTES,
            max_concurrent_streams: DEFAULT_MAX_CONCURRENT_STREAMS,
            single_pipe_bulk_burst: DEFAULT_SINGLE_PIPE_BULK_BURST,
            accept_incoming_streams: true,
        }
    }
}

/// Snapshot of live multiplexer counters.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MuxStats {
    pub open_streams: usize,
    pub opening_streams: usize,
    pub session_reassembly_bytes: usize,
    pub session_recv_bytes: usize,
    pub peak_session_bytes: usize,
    pub peak_stream_bytes: usize,
    pub max_session_bytes: usize,
    pub max_stream_bytes: usize,
    pub frames_sent: [u64; 3],
    pub frames_recv: [u64; 3],
}

impl MuxStats {
    pub fn total_frames_recv(&self) -> u64 {
        self.frames_recv[0] + self.frames_recv[1] + self.frames_recv[2]
    }

    pub fn total_frames_sent(&self) -> u64 {
        self.frames_sent[0] + self.frames_sent[1] + self.frames_sent[2]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MuxPhase {
    Open,
    Closing,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalStreamState {
    Open,
    Closing,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RemoteStreamState {
    Open,
    Draining,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum StreamLifecycle {
    Active {
        local: LocalStreamState,
        remote: RemoteStreamState,
    },
    Closed,
    Cancelled {
        code: CancelCode,
        reason: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OutboundKind {
    Open,
    Data,
}

pub(crate) struct OutboundItem {
    pub kind: OutboundKind,
    pub data: Bytes,
    pub aux: u32,
    pub fin: bool,
    pub offset: usize,
    pub done: Option<oneshot::Sender<Result<(), HublinkError>>>,
}

struct FragmentBuffer {
    chunks: Vec<Bytes>,
    bytes: usize,
    aux: u32,
}

impl FragmentBuffer {
    fn new(aux: u32) -> Self {
        Self {
            chunks: Vec::new(),
            bytes: 0,
            aux,
        }
    }

    fn append(&mut self, payload: Bytes, session_reassembly_bytes: &mut usize) {
        if payload.is_empty() {
            return;
        }
        let len = payload.len();
        self.chunks.push(payload);
        self.bytes += len;
        *session_reassembly_bytes += len;
    }

    fn finish(mut self, last: Bytes, session_reassembly_bytes: &mut usize) -> Bytes {
        if self.bytes == 0 {
            return last;
        }
        let total = self.bytes + last.len();
        if !last.is_empty() {
            self.chunks.push(last);
        }
        let out = concat_chunks(&self.chunks, total);
        *session_reassembly_bytes = session_reassembly_bytes.saturating_sub(self.bytes);
        out
    }

    fn release(self, session_reassembly_bytes: &mut usize) {
        *session_reassembly_bytes = session_reassembly_bytes.saturating_sub(self.bytes);
    }
}

struct PauseState {
    bypass: Option<BypassPredicate>,
    message_limit: usize,
}

/// Whether the application reads a stream. Its messages always pass through
/// `recv_queue`, so the queue's length alone does not tell a reader that is about
/// to take them from an application that is not reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reader {
    /// The application has not had its turn to attach a reader yet.
    Undecided,
    Absent {
        message_limit: usize,
    },
    Attached,
}

struct StreamEntry {
    id: u32,
    send_lane: LaneClass,
    recv_lane: LaneClass,
    recv_window: usize,
    outbound: VecDeque<OutboundItem>,
    outbound_bytes: usize,
    recv_queue: VecDeque<InboundMessage>,
    bypass_queue: VecDeque<InboundMessage>,
    partial: Option<FragmentBuffer>,
    recv_buffered: usize,
    bypass_buffered: usize,
    received_bytes: u64,
    consumed_bytes: u64,
    advertised_credit: u64,
    peer_credit: u64,
    bytes_sent: u64,
    lifecycle: StreamLifecycle,
    remote_end_delivered: bool,
    reader: Reader,
    paused: Option<PauseState>,
    in_ready_queue: bool,
    recv_notify: Arc<Notify>,
    write_notify: Arc<Notify>,
}

impl StreamEntry {
    fn has_sendable_frame(&self) -> bool {
        if !matches!(self.lifecycle, StreamLifecycle::Active { .. }) {
            return false;
        }
        let Some(head) = self.outbound.front() else {
            return false;
        };
        head.kind == OutboundKind::Open
            || head.data.is_empty()
            || self.bytes_sent < self.peer_credit
    }

    /// How many messages `recv_queue` may hold. A reader that runs is bounded by
    /// memory; one that does not run gets `MAX_PENDING_MESSAGES` more than were
    /// queued when it stopped.
    fn recv_message_limit(&self, attached_limit: usize) -> usize {
        match (&self.paused, self.reader) {
            (Some(paused), _) => paused.message_limit,
            (None, Reader::Absent { message_limit }) => message_limit,
            (None, Reader::Undecided | Reader::Attached) => attached_limit,
        }
    }

    fn stopped_message_limit(&self, attached_limit: usize) -> usize {
        (self.recv_queue.len() + MAX_PENDING_MESSAGES).min(attached_limit)
    }

    /// Whether `poll_stream_recv` would yield an event.
    fn has_recv_event(&self) -> bool {
        if !self.bypass_queue.is_empty() {
            return true;
        }
        self.paused.is_none()
            && (!self.recv_queue.is_empty()
                || matches!(
                    self.lifecycle,
                    StreamLifecycle::Active {
                        remote: RemoteStreamState::Draining,
                        ..
                    }
                )
                || self.has_undelivered_end())
    }

    fn has_undelivered_end(&self) -> bool {
        !self.remote_end_delivered
            && matches!(
                self.lifecycle,
                StreamLifecycle::Active {
                    remote: RemoteStreamState::Ended,
                    ..
                }
            )
    }

    fn recv_buffered_bytes(&self) -> usize {
        self.recv_buffered + self.bypass_buffered + self.partial.as_ref().map_or(0, |p| p.bytes)
    }
}

struct PendingPing {
    sent_at: Instant,
    reply: oneshot::Sender<Result<Duration, HublinkError>>,
}

/// Commit receipt returned alongside an outbound frame so FIN and send promises
/// settle only once the underlying transport accepts the frame.
pub struct FrameCommit {
    stream_id: u32,
    fin: bool,
    done: Option<oneshot::Sender<Result<(), HublinkError>>>,
}

/// Result of polling `MuxEngine` for the next outbound L1 plaintext frame.
pub enum PollOutbound {
    /// A plaintext L1 frame ready to encrypt (if L2) and send on `lane`.
    Frame {
        lane: LaneClass,
        frame: Bytes,
        commit: Option<FrameCommit>,
    },
    /// On single-pipe transports, the bulk burst limit was reached; yield to the
    /// executor so control/events frames can preempt bulk traffic, then poll again.
    YieldBulk,
    /// No writable frames are currently ready.
    None,
}

type Delivery<T> = (T, OwnedSemaphorePermit);

/// OPEN and SESSION_MSG payloads stay charged until the consumer takes them,
/// even when the peer has already cancelled the stream.
pub struct MuxReceiver<T>(mpsc::Receiver<Delivery<T>>);

impl<T> MuxReceiver<T> {
    pub async fn recv(&mut self) -> Option<T> {
        self.0.recv().await.map(|(item, _)| item)
    }

    pub fn try_recv(&mut self) -> Result<T, mpsc::error::TryRecvError> {
        self.0.try_recv().map(|(item, _)| item)
    }
}

pub(crate) struct MuxInner {
    pub(crate) role: Role,
    pub(crate) single_pipe: bool,
    pub(crate) max_payload: usize,
    pub(crate) max_message_bytes: usize,
    pub(crate) initial_stream_window: usize,
    pub(crate) bulk_stream_window: usize,
    pub(crate) max_stream_recv_bytes: usize,
    pub(crate) max_session_recv_bytes: usize,
    pub(crate) max_session_reassembly_bytes: usize,
    pub(crate) max_concurrent_streams: usize,
    pub(crate) single_pipe_bulk_burst: usize,
    pub(crate) accept_incoming_streams: bool,

    phase: MuxPhase,
    close_reason: Option<String>,
    peer_goaway: Option<String>,

    next_stream_id: u64,
    peer_parity: u32,
    peer_confirmed_watermark: i64,
    peer_seen_above_watermark: HashSet<u32>,
    last_accepted_peer_stream_id: u32,

    streams: HashMap<u32, StreamEntry>,
    /// Retained terminal states for streams whose handles have not yet observed
    /// End/Cancelled, cleaned up on consumption or close.
    terminal_streams: HashMap<u32, StreamLifecycle>,
    opening_streams: HashMap<u32, FragmentBuffer>,
    session_message: Option<FragmentBuffer>,

    session_reassembly_bytes: usize,
    session_recv_bytes: usize,
    peak_session_bytes: usize,
    peak_stream_bytes: usize,
    session_recv_messages: usize,

    control_frames: VecDeque<Bytes>,
    ready_streams: [VecDeque<u32>; 3],

    next_ping_id: u32,
    pending_pings: HashMap<u32, PendingPing>,

    frames_sent: [u64; 3],
    frames_recv: [u64; 3],

    delivery_budget: Arc<Semaphore>,
    incoming_streams_tx: Option<mpsc::Sender<Delivery<MuxStream>>>,
    session_msg_tx: Option<mpsc::Sender<Delivery<Bytes>>>,
    closed_tx: watch::Sender<Option<String>>,
}

impl MuxInner {
    fn new(
        opts: MuxOptions,
        incoming_streams_tx: mpsc::Sender<Delivery<MuxStream>>,
        session_msg_tx: mpsc::Sender<Delivery<Bytes>>,
        closed_tx: watch::Sender<Option<String>>,
    ) -> Result<Self, HublinkError> {
        let max_frame_bytes = opts.max_frame_bytes;
        if max_frame_bytes <= FRAME_HEADER_LEN {
            return Err(HublinkError::Frame(FrameCodecError::InvalidMaxPayload));
        }
        let next_stream_id = match opts.role {
            Role::Initiator => 1,
            Role::Responder => 2,
        };
        let peer_parity = match opts.role {
            Role::Initiator => 0,
            Role::Responder => 1,
        };
        let peer_confirmed_watermark = match opts.role {
            Role::Initiator => 0,
            Role::Responder => -1,
        };
        Ok(Self {
            role: opts.role,
            single_pipe: opts.single_pipe,
            max_payload: max_frame_bytes - FRAME_HEADER_LEN,
            max_message_bytes: opts.max_message_bytes,
            initial_stream_window: opts.initial_stream_window,
            bulk_stream_window: opts.bulk_stream_window,
            max_stream_recv_bytes: opts.max_stream_recv_bytes,
            max_session_recv_bytes: opts.max_session_recv_bytes,
            max_session_reassembly_bytes: opts.max_session_reassembly_bytes,
            max_concurrent_streams: opts.max_concurrent_streams,
            single_pipe_bulk_burst: opts.single_pipe_bulk_burst.max(1),
            accept_incoming_streams: opts.accept_incoming_streams,
            phase: MuxPhase::Open,
            close_reason: None,
            peer_goaway: None,
            next_stream_id,
            peer_parity,
            peer_confirmed_watermark,
            peer_seen_above_watermark: HashSet::new(),
            last_accepted_peer_stream_id: 0,
            streams: HashMap::new(),
            terminal_streams: HashMap::new(),
            opening_streams: HashMap::new(),
            session_message: None,
            session_reassembly_bytes: 0,
            session_recv_bytes: 0,
            peak_session_bytes: 0,
            peak_stream_bytes: 0,
            session_recv_messages: 0,
            control_frames: VecDeque::new(),
            ready_streams: [VecDeque::new(), VecDeque::new(), VecDeque::new()],
            next_ping_id: 1,
            pending_pings: HashMap::new(),
            frames_sent: [0; 3],
            frames_recv: [0; 3],
            delivery_budget: Arc::new(Semaphore::new(opts.max_session_recv_bytes)),
            incoming_streams_tx: Some(incoming_streams_tx),
            session_msg_tx: Some(session_msg_tx),
            closed_tx,
        })
    }

    fn recv_window_for(&self, recv_lane: LaneClass) -> usize {
        if recv_lane != LaneClass::Bulk {
            return self.initial_stream_window;
        }
        let safe_bulk_cap = self
            .initial_stream_window
            .max(self.max_stream_recv_bytes / 2);
        self.initial_stream_window
            .max(self.bulk_stream_window.min(safe_bulk_cap))
    }

    fn would_overflow_reassembly(&self, add_bytes: usize) -> bool {
        self.session_reassembly_bytes.saturating_add(add_bytes) > self.max_session_reassembly_bytes
    }

    fn would_overflow_session_recv(&self, add_bytes: usize) -> bool {
        self.session_recv_bytes
            .saturating_add(self.session_reassembly_bytes)
            .saturating_add(add_bytes)
            > self.delivery_budget.available_permits()
    }

    // The same accounting as admission, including outstanding deliveries
    // and fragments retained before a stream or message becomes visible.
    fn record_peak(&mut self, stream: usize, extra: usize) {
        self.peak_stream_bytes = self.peak_stream_bytes.max(stream);
        self.peak_session_bytes = self.peak_session_bytes.max(
            self.session_recv_bytes
                + self.session_reassembly_bytes
                + extra
                + self.max_session_recv_bytes
                - self.delivery_budget.available_permits(),
        );
    }

    fn reserve_delivery(&self, bytes: usize) -> Option<OwnedSemaphorePermit> {
        self.delivery_budget
            .clone()
            .try_acquire_many_owned(bytes.try_into().ok()?)
            .ok()
    }

    fn attached_message_limit(&self) -> usize {
        MAX_PENDING_MESSAGES.max(self.max_stream_recv_bytes / QUEUED_MESSAGE_OVERHEAD)
    }

    /// Whether the streams together hold so many messages that none may queue
    /// more than `MAX_PENDING_MESSAGES`.
    fn session_messages_exhausted(&self) -> bool {
        self.session_recv_messages >= self.max_session_recv_bytes / QUEUED_MESSAGE_OVERHEAD
    }

    fn push_control_frame(&mut self, frame: Bytes) {
        if self.phase == MuxPhase::Closed {
            return;
        }
        self.control_frames.push_back(frame);
    }

    fn enqueue_ready(&mut self, id: u32) {
        if self.phase == MuxPhase::Closed {
            return;
        }
        if let Some(st) = self.streams.get_mut(&id) {
            if !st.in_ready_queue && st.has_sendable_frame() {
                st.in_ready_queue = true;
                self.ready_streams[st.send_lane.index()].push_back(id);
            }
        }
    }

    fn has_seen_peer_id(&self, id: u32) -> bool {
        (id as i64) <= self.peer_confirmed_watermark || self.peer_seen_above_watermark.contains(&id)
    }

    fn record_peer_id_seen(&mut self, id: u32) -> bool {
        if (id as i64) <= self.peer_confirmed_watermark {
            return true;
        }
        self.peer_seen_above_watermark.insert(id);
        loop {
            let next = self.peer_confirmed_watermark + 2;
            if next < 0 || next > u32::MAX as i64 {
                break;
            }
            let next_u32 = next as u32;
            if self.peer_seen_above_watermark.remove(&next_u32) {
                self.peer_confirmed_watermark = next;
            } else {
                break;
            }
        }
        if self.peer_seen_above_watermark.len() <= DEFAULT_MAX_OUT_OF_ORDER_IDS {
            true
        } else {
            self.close("too many out-of-order stream IDs");
            false
        }
    }

    fn stats(&self) -> MuxStats {
        MuxStats {
            open_streams: self.streams.len(),
            opening_streams: self.opening_streams.len(),
            session_reassembly_bytes: self.session_reassembly_bytes,
            session_recv_bytes: self.session_recv_bytes
                + (self.max_session_recv_bytes - self.delivery_budget.available_permits()),
            peak_session_bytes: self.peak_session_bytes,
            peak_stream_bytes: self.peak_stream_bytes,
            max_session_bytes: self.max_session_recv_bytes,
            max_stream_bytes: self.max_stream_recv_bytes,
            frames_sent: self.frames_sent,
            frames_recv: self.frames_recv,
        }
    }

    pub(crate) fn is_stream_closed(&self, id: u32) -> bool {
        match self.streams.get(&id) {
            Some(st) => !matches!(st.lifecycle, StreamLifecycle::Active { .. }),
            None => true,
        }
    }

    pub(crate) fn stream_recv_buffered_bytes(&self, id: u32) -> usize {
        self.streams
            .get(&id)
            .map_or(0, StreamEntry::recv_buffered_bytes)
    }

    pub(crate) fn stream_write_state(&self, id: u32) -> Result<usize, HublinkError> {
        if self.phase == MuxPhase::Closed {
            return Err(HublinkError::MuxClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }
        let Some(st) = self.streams.get(&id) else {
            return Err(HublinkError::StreamClosed);
        };
        match &st.lifecycle {
            StreamLifecycle::Active {
                local: LocalStreamState::Open,
                ..
            } => Ok(st.outbound_bytes),
            StreamLifecycle::Cancelled { code, reason } => Err(HublinkError::StreamCancelled {
                code: code.as_u8(),
                reason: reason.clone(),
            }),
            _ => Err(HublinkError::StreamClosed),
        }
    }

    fn open_stream(
        &mut self,
        opts: OpenStreamOptions,
        inner_arc: &Arc<Mutex<MuxInner>>,
        wake_driver: &Arc<Notify>,
    ) -> Result<MuxStream, HublinkError> {
        match self.phase {
            MuxPhase::Open => {}
            MuxPhase::Closing => return Err(HublinkError::MuxClosing),
            MuxPhase::Closed => {
                return Err(HublinkError::MuxClosed(
                    self.close_reason.clone().unwrap_or_else(|| "closed".into()),
                ));
            }
        }
        if self.streams.len() + self.opening_streams.len() >= self.max_concurrent_streams {
            return Err(HublinkError::MaxStreamsReached(self.max_concurrent_streams));
        }
        if opts.payload.len() > self.max_message_bytes {
            return Err(HublinkError::Frame(FrameCodecError::MessageTooLarge {
                len: opts.payload.len(),
                limit: self.max_message_bytes,
            }));
        }
        if self.next_stream_id > 0xffff_fffe {
            return Err(HublinkError::StreamIdExhausted);
        }
        let id = self.next_stream_id as u32;
        self.next_stream_id += 2;

        let lanes = opts.lanes.unwrap_or_else(|| opts.kind.default_lanes());
        let recv_window = self.recv_window_for(lanes.resp);
        let recv_notify = Arc::new(Notify::new());
        let write_notify = Arc::new(Notify::new());

        let mut entry = StreamEntry {
            id,
            send_lane: lanes.init,
            recv_lane: lanes.resp,
            recv_window,
            outbound: VecDeque::new(),
            outbound_bytes: opts.payload.len(),
            recv_queue: VecDeque::new(),
            bypass_queue: VecDeque::new(),
            partial: None,
            recv_buffered: 0,
            bypass_buffered: 0,
            received_bytes: 0,
            consumed_bytes: 0,
            advertised_credit: self.initial_stream_window as u64,
            peer_credit: self.initial_stream_window as u64,
            bytes_sent: 0,
            lifecycle: StreamLifecycle::Active {
                local: if opts.fin {
                    LocalStreamState::Closing
                } else {
                    LocalStreamState::Open
                },
                remote: RemoteStreamState::Open,
            },
            remote_end_delivered: false,
            reader: Reader::Undecided,
            paused: None,
            in_ready_queue: false,
            recv_notify: recv_notify.clone(),
            write_notify: write_notify.clone(),
        };

        let aux = encode_open_aux(opts.kind, lanes);
        entry.outbound.push_back(OutboundItem {
            kind: OutboundKind::Open,
            data: opts.payload.clone(),
            aux,
            fin: opts.fin,
            offset: 0,
            done: None,
        });

        self.streams.insert(id, entry);
        self.enqueue_ready(id);

        Ok(MuxStream::new(
            id,
            opts.kind,
            lanes.init,
            lanes.resp,
            opts.payload,
            inner_arc.clone(),
            wake_driver.clone(),
            recv_notify,
            write_notify,
        ))
    }

    pub(crate) fn enqueue_stream_item(
        &mut self,
        id: u32,
        item: OutboundItem,
    ) -> Result<(), HublinkError> {
        if self.phase == MuxPhase::Closed {
            return Err(HublinkError::MuxClosed(
                self.close_reason.clone().unwrap_or_else(|| "closed".into()),
            ));
        }
        let Some(st) = self.streams.get_mut(&id) else {
            return Err(HublinkError::StreamClosed);
        };
        match st.lifecycle {
            StreamLifecycle::Active {
                local: LocalStreamState::Open,
                remote,
            } => {
                if item.fin {
                    st.lifecycle = StreamLifecycle::Active {
                        local: LocalStreamState::Closing,
                        remote,
                    };
                }
                st.outbound_bytes += item.data.len();
                st.outbound.push_back(item);
            }
            StreamLifecycle::Cancelled { code, ref reason } => {
                return Err(HublinkError::StreamCancelled {
                    code: code.as_u8(),
                    reason: reason.clone(),
                });
            }
            _ => return Err(HublinkError::StreamClosed),
        }
        self.enqueue_ready(id);
        Ok(())
    }

    pub(crate) fn pause_stream(&mut self, id: u32, bypass: Option<BypassPredicate>) {
        let attached_limit = self.attached_message_limit();
        if let Some(st) = self.streams.get_mut(&id) {
            if matches!(st.lifecycle, StreamLifecycle::Active { .. }) {
                let message_limit = match &st.paused {
                    Some(paused) => paused.message_limit,
                    None => st.stopped_message_limit(attached_limit),
                };
                st.paused = Some(PauseState {
                    bypass,
                    message_limit,
                });
            }
        }
    }

    /// Marks the stream as read by the application. Polling it does so too; a
    /// reader that starts asynchronously calls this at once.
    pub(crate) fn attach_reader(&mut self, id: u32) {
        if let Some(st) = self.streams.get_mut(&id) {
            st.reader = Reader::Attached;
        }
    }

    pub(crate) fn resume_stream(&mut self, id: u32) -> bool {
        let Some(st) = self.streams.get_mut(&id) else {
            return false;
        };
        if st.paused.is_none() || !matches!(st.lifecycle, StreamLifecycle::Active { .. }) {
            return false;
        }
        st.paused = None;
        st.recv_notify.notify_waiters();
        false
    }

    pub(crate) fn poll_stream_recv(&mut self, id: u32) -> (Option<StreamEvent>, bool) {
        let mut credit_frame: Option<Bytes> = None;
        let mut retire = false;
        let mut result: Option<StreamEvent> = None;

        if let Some(st) = self.streams.get_mut(&id) {
            st.reader = Reader::Attached;
            // 1. Bypass frames always deliver first, even while paused, and
            // advance consumed_bytes/credit only when popped by the consumer.
            if let Some(msg) = st.bypass_queue.pop_front() {
                let len = msg.data.len();
                st.bypass_buffered = st.bypass_buffered.saturating_sub(len);
                self.session_recv_bytes = self.session_recv_bytes.saturating_sub(len);
                self.session_recv_messages -= 1;
                st.consumed_bytes += len as u64;
                if matches!(
                    st.lifecycle,
                    StreamLifecycle::Active {
                        remote: RemoteStreamState::Open,
                        ..
                    }
                ) {
                    let desired = st.consumed_bytes + st.recv_window as u64;
                    credit_frame = maybe_build_credit(st, desired, self.single_pipe);
                }
                result = Some(StreamEvent::Message(msg));
            } else if st.paused.is_none() {
                // 2. When unpaused, deliver queued inbound messages in order and replenish credit.
                if let Some(msg) = st.recv_queue.pop_front() {
                    let len = msg.data.len();
                    st.recv_buffered = st.recv_buffered.saturating_sub(len);
                    self.session_recv_bytes = self.session_recv_bytes.saturating_sub(len);
                    self.session_recv_messages -= 1;
                    st.consumed_bytes += len as u64;

                    let desired = st.consumed_bytes + st.recv_window as u64;
                    credit_frame = maybe_build_credit(st, desired, self.single_pipe);
                    result = Some(StreamEvent::Message(msg));
                } else if let StreamLifecycle::Active { local, remote } = st.lifecycle {
                    if remote == RemoteStreamState::Draining {
                        st.remote_end_delivered = true;
                        if local == LocalStreamState::Ended {
                            st.lifecycle = StreamLifecycle::Closed;
                            retire = true;
                        } else {
                            st.lifecycle = StreamLifecycle::Active {
                                local,
                                remote: RemoteStreamState::Ended,
                            };
                        }
                        result = Some(StreamEvent::End);
                    } else if st.has_undelivered_end() {
                        st.remote_end_delivered = true;
                        result = Some(StreamEvent::End);
                    }
                }
            }
        } else if let Some(term) = self.terminal_streams.remove(&id) {
            result = match term {
                StreamLifecycle::Closed => Some(StreamEvent::End),
                StreamLifecycle::Cancelled { code, reason } => {
                    Some(StreamEvent::Cancelled { code, reason })
                }
                StreamLifecycle::Active { .. } => None,
            };
        }

        if retire {
            self.streams.remove(&id);
        }

        let wake = if let Some(cf) = credit_frame {
            self.push_control_frame(cf);
            true
        } else {
            false
        };
        (result, wake)
    }

    pub(crate) fn stream_has_recv_event(&self, id: u32) -> bool {
        match self.streams.get(&id) {
            Some(st) => st.has_recv_event(),
            None => self.terminal_streams.contains_key(&id),
        }
    }

    /// Whether the stream is over in both directions and `poll_stream_recv` has
    /// nothing left to yield for it.
    pub(crate) fn is_stream_finished(&self, id: u32) -> bool {
        !self.streams.contains_key(&id) && !self.terminal_streams.contains_key(&id)
    }

    /// Polls ONLY for a terminal event (`Cancelled`, or pure `End` with zero
    /// buffered messages while unpaused) without popping queued inbound messages
    /// or replenishing flow credit. Used by N-API stream wrappers before a JS
    /// `onMessage` listener is attached or before zero-copy splicing takes over.
    pub(crate) fn poll_stream_terminal_unattached(&mut self, id: u32) -> Option<StreamEvent> {
        let attached_limit = self.attached_message_limit();
        if let Some(st) = self.streams.get_mut(&id) {
            if st.reader == Reader::Undecided {
                st.reader = Reader::Absent {
                    message_limit: st.stopped_message_limit(attached_limit),
                };
            }
            if st.paused.is_none()
                && st.recv_queue.is_empty()
                && st.bypass_queue.is_empty()
                && st.has_undelivered_end()
            {
                st.remote_end_delivered = true;
                return Some(StreamEvent::End);
            }
            return None;
        }
        self.terminal_streams
            .remove(&id)
            .and_then(|term| match term {
                StreamLifecycle::Closed => Some(StreamEvent::End),
                StreamLifecycle::Cancelled { code, reason } => {
                    Some(StreamEvent::Cancelled { code, reason })
                }
                StreamLifecycle::Active { .. } => None,
            })
    }

    pub(crate) fn drop_stream_handle(&mut self, id: u32) {
        self.terminal_streams.remove(&id);
    }

    pub(crate) fn cancel_stream_by_id(
        &mut self,
        id: u32,
        code: CancelCode,
        reason: &str,
        send_frame: bool,
    ) -> bool {
        let Some(mut st) = self.streams.remove(&id) else {
            return false;
        };
        if !matches!(st.lifecycle, StreamLifecycle::Active { .. }) {
            return false;
        }
        if let Some(partial) = st.partial.take() {
            partial.release(&mut self.session_reassembly_bytes);
        }
        let queued_total = st.recv_buffered.saturating_add(st.bypass_buffered);
        if queued_total > 0 {
            self.session_recv_bytes = self.session_recv_bytes.saturating_sub(queued_total);
            st.recv_buffered = 0;
            st.bypass_buffered = 0;
        }
        self.session_recv_messages -= st.recv_queue.len() + st.bypass_queue.len();
        st.recv_queue.clear();
        st.bypass_queue.clear();

        let err_reason = reason.to_string();
        for mut item in st.outbound.drain(..) {
            if let Some(tx) = item.done.take() {
                let _ = tx.send(Err(HublinkError::StreamCancelled {
                    code: code.as_u8(),
                    reason: err_reason.clone(),
                }));
            }
        }
        st.outbound_bytes = 0;

        self.terminal_streams.insert(
            id,
            StreamLifecycle::Cancelled {
                code,
                reason: err_reason,
            },
        );
        st.recv_notify.notify_waiters();
        st.write_notify.notify_waiters();

        if send_frame && self.phase != MuxPhase::Closed {
            if let Ok(frame) = encode_frame(
                FrameType::Cancel,
                0,
                id,
                code.as_u8() as u32,
                &encode_cancel_reason(reason),
            ) {
                self.push_control_frame(frame);
                return true;
            }
        }
        false
    }

    fn abort_streams(&mut self, reason: &str) {
        for id in self.streams.keys().copied().collect::<Vec<_>>() {
            self.cancel_stream_by_id(id, CancelCode::Cancelled, reason, false);
        }
        for (_, p) in self.opening_streams.drain() {
            p.release(&mut self.session_reassembly_bytes);
        }
        if let Some(sm) = self.session_message.take() {
            sm.release(&mut self.session_reassembly_bytes);
        }
        self.control_frames.clear();
        for q in &mut self.ready_streams {
            q.clear();
        }
    }

    fn close(&mut self, reason: &str) {
        if self.phase == MuxPhase::Closed {
            return;
        }
        let reason_str = if reason.is_empty() {
            "closed".to_string()
        } else {
            reason.to_string()
        };
        self.phase = MuxPhase::Closed;
        self.close_reason = Some(reason_str.clone());

        self.abort_streams(&reason_str);

        for (_, pending) in self.pending_pings.drain() {
            let _ = pending
                .reply
                .send(Err(HublinkError::MuxClosed(reason_str.clone())));
        }

        // Drop channel senders so incoming_streams / session_messages receivers terminate cleanly.
        self.incoming_streams_tx = None;
        self.session_msg_tx = None;

        let _ = self.closed_tx.send(Some(reason_str));
    }

    fn pop_from_lane_queue(&mut self, lane: LaneClass) -> Option<(Bytes, Option<FrameCommit>)> {
        let q_idx = lane.index();
        let total = self.ready_streams[q_idx].len();
        for _ in 0..total {
            let Some(id) = self.ready_streams[q_idx].pop_front() else {
                break;
            };
            let max_payload = self.max_payload;
            let Some(st) = self.streams.get_mut(&id) else {
                continue;
            };
            st.in_ready_queue = false;
            if !st.has_sendable_frame() {
                continue;
            }

            let Some(head) = st.outbound.front_mut() else {
                continue;
            };
            let frame_type = match head.kind {
                OutboundKind::Open => FrameType::Open,
                OutboundKind::Data => FrameType::Data,
            };
            let remaining = head.data.len() - head.offset;
            let mut take = max_payload.min(remaining);
            if frame_type == FrameType::Data && take > 0 {
                let credit = st.peer_credit.saturating_sub(st.bytes_sent);
                if credit == 0 {
                    continue;
                }
                if credit < take as u64 {
                    take = credit as usize;
                }
                st.bytes_sent += take as u64;
            }

            let start = head.offset;
            head.offset += take;
            st.outbound_bytes = st.outbound_bytes.saturating_sub(take);
            let payload_slice = &head.data[start..head.offset];
            let more = head.offset < head.data.len();

            let (frame, commit) = if more {
                let f = encode_frame(frame_type, flags::MORE, st.id, head.aux, payload_slice)
                    .expect("valid flags");
                (f, None)
            } else {
                let fin_flag = if head.fin { flags::FIN } else { 0 };
                let f = encode_frame(frame_type, fin_flag, st.id, head.aux, payload_slice)
                    .expect("valid flags");
                let item = st.outbound.pop_front().expect("checked front");
                let commit = if item.fin || item.done.is_some() {
                    Some(FrameCommit {
                        stream_id: id,
                        fin: item.fin,
                        done: item.done,
                    })
                } else {
                    None
                };
                (f, commit)
            };

            st.write_notify.notify_waiters();

            if st.has_sendable_frame() {
                // Round-robin: rotate to back of this lane's ready queue.
                st.in_ready_queue = true;
                self.ready_streams[q_idx].push_back(id);
            }
            return Some((frame, commit));
        }
        None
    }

    fn poll_next_frame(
        &mut self,
        lane_writable: [bool; 3],
        bulk_sent_in_burst: &mut usize,
    ) -> PollOutbound {
        if self.phase == MuxPhase::Closed {
            return PollOutbound::None;
        }

        if self.single_pipe {
            if !lane_writable[LaneClass::Control.index()] {
                return PollOutbound::None;
            }
            // Strict priority: control frames > control streams > events streams > bulk streams (capped burst).
            if let Some(frame) = self.control_frames.pop_front() {
                self.frames_sent[LaneClass::Control.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Control,
                    frame,
                    commit: None,
                };
            }
            if let Some((frame, commit)) = self.pop_from_lane_queue(LaneClass::Control) {
                self.frames_sent[LaneClass::Control.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Control,
                    frame,
                    commit,
                };
            }
            if let Some((frame, commit)) = self.pop_from_lane_queue(LaneClass::Events) {
                self.frames_sent[LaneClass::Events.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Events,
                    frame,
                    commit,
                };
            }
            if !self.ready_streams[LaneClass::Bulk.index()].is_empty() {
                if *bulk_sent_in_burst >= self.single_pipe_bulk_burst {
                    return PollOutbound::YieldBulk;
                }
                if let Some((frame, commit)) = self.pop_from_lane_queue(LaneClass::Bulk) {
                    *bulk_sent_in_burst += 1;
                    self.frames_sent[LaneClass::Bulk.index()] += 1;
                    return PollOutbound::Frame {
                        lane: LaneClass::Bulk,
                        frame,
                        commit,
                    };
                }
            }
            return PollOutbound::None;
        }

        // Multi-lane: each lane drains independently so saturated bulk never stalls control or events.
        if lane_writable[LaneClass::Control.index()] {
            if let Some(frame) = self.control_frames.pop_front() {
                self.frames_sent[LaneClass::Control.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Control,
                    frame,
                    commit: None,
                };
            }
            if let Some((frame, commit)) = self.pop_from_lane_queue(LaneClass::Control) {
                self.frames_sent[LaneClass::Control.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Control,
                    frame,
                    commit,
                };
            }
        }
        if lane_writable[LaneClass::Events.index()] {
            if let Some((frame, commit)) = self.pop_from_lane_queue(LaneClass::Events) {
                self.frames_sent[LaneClass::Events.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Events,
                    frame,
                    commit,
                };
            }
        }
        if lane_writable[LaneClass::Bulk.index()] {
            if let Some((frame, commit)) = self.pop_from_lane_queue(LaneClass::Bulk) {
                self.frames_sent[LaneClass::Bulk.index()] += 1;
                return PollOutbound::Frame {
                    lane: LaneClass::Bulk,
                    frame,
                    commit,
                };
            }
        }
        PollOutbound::None
    }

    fn commit_frame(&mut self, commit: FrameCommit) {
        if commit.fin {
            let mut retire_notify: Option<(bool, Arc<Notify>)> = None;
            if let Some(st) = self.streams.get_mut(&commit.stream_id) {
                if let StreamLifecycle::Active { local, remote } = st.lifecycle {
                    if local != LocalStreamState::Ended {
                        if remote == RemoteStreamState::Ended {
                            st.lifecycle = StreamLifecycle::Closed;
                            retire_notify =
                                Some((!st.remote_end_delivered, st.recv_notify.clone()));
                        } else {
                            st.lifecycle = StreamLifecycle::Active {
                                local: LocalStreamState::Ended,
                                remote,
                            };
                        }
                    }
                }
            }
            if let Some((needs_terminal, notify)) = retire_notify {
                self.streams.remove(&commit.stream_id);
                if needs_terminal {
                    self.terminal_streams
                        .insert(commit.stream_id, StreamLifecycle::Closed);
                }
                notify.notify_waiters();
            }
        }
        if let Some(tx) = commit.done {
            let _ = tx.send(Ok(()));
        }
    }

    fn fail_frame(&mut self, commit: FrameCommit, reason: &str) {
        if let Some(tx) = commit.done {
            let _ = tx.send(Err(HublinkError::StreamCancelled {
                code: CancelCode::Cancelled.as_u8(),
                reason: reason.to_string(),
            }));
        }
    }

    fn handle_incoming(
        &mut self,
        arrived_lane: LaneClass,
        raw: Bytes,
        shared_underlying_pipe: bool,
        inner_arc: &Arc<Mutex<MuxInner>>,
        wake_driver: &Arc<Notify>,
    ) {
        if self.phase == MuxPhase::Closed {
            return;
        }
        self.frames_recv[arrived_lane.index()] += 1;

        let frame = match decode_frame(raw) {
            Ok(f) => f,
            Err(e) => {
                self.close(&e.to_string());
                return;
            }
        };

        match frame.frame_type {
            FrameType::Open => self.handle_open(
                frame,
                arrived_lane,
                shared_underlying_pipe,
                inner_arc,
                wake_driver,
            ),
            FrameType::Data => self.handle_data(frame, arrived_lane, shared_underlying_pipe),
            FrameType::Cancel => {
                if !shared_underlying_pipe && arrived_lane != LaneClass::Control {
                    self.close("CANCEL received on non-control lane");
                    return;
                }
                self.handle_cancel(frame);
            }
            FrameType::Credit => {
                if !shared_underlying_pipe && arrived_lane != LaneClass::Control {
                    self.close("CREDIT received on non-control lane");
                    return;
                }
                self.handle_credit(frame);
            }
            FrameType::Ping => {
                if !shared_underlying_pipe && arrived_lane != LaneClass::Control {
                    self.close("PING received on non-control lane");
                    return;
                }
                self.handle_ping(frame);
            }
            FrameType::Goaway => {
                let parsed = decode_goaway_payload(&frame.payload);
                self.peer_goaway = parsed.as_ref().map(|(_, r)| r.clone());
                let msg = match parsed {
                    Some((code, reason)) => format!("goaway({code}): {reason}"),
                    None => "goaway".to_string(),
                };
                self.close(&msg);
            }
            FrameType::SessionMsg => {
                if !shared_underlying_pipe && arrived_lane != LaneClass::Control {
                    self.close("SESSION_MSG received on non-control lane");
                    return;
                }
                self.handle_session_msg(frame);
            }
        }
    }

    fn discard_opening(&mut self, id: u32) -> bool {
        if let Some(pending) = self.opening_streams.remove(&id) {
            pending.release(&mut self.session_reassembly_bytes);
            true
        } else {
            false
        }
    }

    fn reject_open(&mut self, id: u32, code: CancelCode, reason: &str) {
        self.discard_opening(id);
        if !self.record_peer_id_seen(id) {
            return;
        }
        if let Ok(frame) = encode_frame(
            FrameType::Cancel,
            0,
            id,
            code.as_u8() as u32,
            &encode_cancel_reason(reason),
        ) {
            self.push_control_frame(frame);
        }
    }

    fn handle_open(
        &mut self,
        frame: DecodedFrame,
        arrived_lane: LaneClass,
        shared_underlying_pipe: bool,
        inner_arc: &Arc<Mutex<MuxInner>>,
        wake_driver: &Arc<Notify>,
    ) {
        let id = frame.stream_id;
        if (id & 1) != self.peer_parity {
            self.close(&format!("invalid peer streamId parity: {id}"));
            return;
        }

        let has_pending = self.opening_streams.contains_key(&id);
        if !has_pending && (self.streams.contains_key(&id) || self.has_seen_peer_id(id)) {
            return;
        }

        if self.phase != MuxPhase::Open {
            self.reject_open(id, CancelCode::Refused, "multiplexer closing");
            return;
        }
        if !self.accept_incoming_streams
            || self
                .incoming_streams_tx
                .as_ref()
                .is_none_or(mpsc::Sender::is_closed)
        {
            self.reject_open(id, CancelCode::Refused, "no stream handler");
            return;
        }

        let Some((kind, lanes)) = decode_open_aux(frame.aux) else {
            self.reject_open(id, CancelCode::ProtocolError, "invalid open aux");
            return;
        };
        if !shared_underlying_pipe && lanes.init != arrived_lane {
            self.reject_open(id, CancelCode::ProtocolError, "open lane mismatch");
            return;
        }
        if let Some(pending) = self.opening_streams.get(&id) {
            if pending.aux != frame.aux {
                self.reject_open(id, CancelCode::ProtocolError, "inconsistent open aux");
                return;
            }
        }

        let more = (frame.flags & flags::MORE) != 0;
        let fin = (frame.flags & flags::FIN) != 0;
        if more && fin {
            self.reject_open(
                id,
                CancelCode::ProtocolError,
                "open frame cannot set both MORE and FIN",
            );
            return;
        }

        if !has_pending
            && self.streams.len() + self.opening_streams.len() >= self.max_concurrent_streams
        {
            self.reject_open(id, CancelCode::Refused, "max streams reached");
            return;
        }

        let len = frame.payload.len();
        let prev_bytes = self.opening_streams.get(&id).map_or(0, |p| p.bytes);
        let total = prev_bytes.saturating_add(len);
        if total > self.max_message_bytes {
            self.reject_open(id, CancelCode::MessageTooLarge, "open payload too large");
            return;
        }
        if self.would_overflow_session_recv(len)
            || ((more || has_pending)
                && (self.would_overflow_reassembly(len) || total > self.max_stream_recv_bytes))
        {
            self.reject_open(id, CancelCode::Overflow, "open reassembly overflow");
            return;
        }

        if more {
            let entry = self
                .opening_streams
                .entry(id)
                .or_insert_with(|| FragmentBuffer::new(frame.aux));
            entry.append(frame.payload, &mut self.session_reassembly_bytes);
            self.record_peak(total, 0);
            return;
        }

        self.record_peak(total, len);
        let payload = match self.opening_streams.remove(&id) {
            Some(pending) => pending.finish(frame.payload, &mut self.session_reassembly_bytes),
            None => frame.payload,
        };
        self.finish_accept_stream(id, kind, lanes, payload, fin, inner_arc, wake_driver);
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_accept_stream(
        &mut self,
        id: u32,
        kind: StreamKind,
        lanes: StreamLanes,
        open_payload: Bytes,
        fin: bool,
        inner_arc: &Arc<Mutex<MuxInner>>,
        wake_driver: &Arc<Notify>,
    ) {
        // Reserve before constructing the handle: dropping a rejected MuxStream
        // would take this same mux lock again.
        let Some(slot) = self
            .incoming_streams_tx
            .clone()
            .and_then(|tx| tx.try_reserve_owned().ok())
        else {
            self.reject_open(id, CancelCode::Refused, "incoming stream queue full");
            return;
        };
        let Some(budget) = self.reserve_delivery(open_payload.len()) else {
            self.reject_open(id, CancelCode::Overflow, "open payload overflow");
            return;
        };
        if !self.record_peer_id_seen(id) {
            return;
        }
        if id > self.last_accepted_peer_stream_id {
            self.last_accepted_peer_stream_id = id;
        }
        // Responder sends on lanes.resp and receives on lanes.init.
        let recv_window = self.recv_window_for(lanes.init);
        let recv_notify = Arc::new(Notify::new());
        let write_notify = Arc::new(Notify::new());

        let mut advertised = self.initial_stream_window as u64;
        let mut expanded_credit: Option<Bytes> = None;
        if !fin && recv_window > self.initial_stream_window {
            advertised = recv_window as u64;
            if let Ok(cf) = encode_frame(
                FrameType::Credit,
                0,
                id,
                0,
                &encode_credit_payload(advertised),
            ) {
                expanded_credit = Some(cf);
            }
        }

        let entry = StreamEntry {
            id,
            send_lane: lanes.resp,
            recv_lane: lanes.init,
            recv_window,
            outbound: VecDeque::new(),
            outbound_bytes: 0,
            recv_queue: VecDeque::new(),
            bypass_queue: VecDeque::new(),
            partial: None,
            recv_buffered: 0,
            bypass_buffered: 0,
            received_bytes: 0,
            consumed_bytes: 0,
            advertised_credit: advertised,
            peer_credit: self.initial_stream_window as u64,
            bytes_sent: 0,
            lifecycle: StreamLifecycle::Active {
                local: LocalStreamState::Open,
                remote: if fin {
                    RemoteStreamState::Ended
                } else {
                    RemoteStreamState::Open
                },
            },
            remote_end_delivered: false,
            reader: Reader::Undecided,
            paused: None,
            in_ready_queue: false,
            recv_notify: recv_notify.clone(),
            write_notify: write_notify.clone(),
        };

        self.streams.insert(id, entry);
        if let Some(cf) = expanded_credit {
            self.push_control_frame(cf);
        }

        let handle = MuxStream::new(
            id,
            kind,
            lanes.resp,
            lanes.init,
            open_payload,
            inner_arc.clone(),
            wake_driver.clone(),
            recv_notify,
            write_notify,
        );
        slot.send((handle, budget));
    }

    fn handle_data(
        &mut self,
        frame: DecodedFrame,
        arrived_lane: LaneClass,
        shared_underlying_pipe: bool,
    ) {
        let id = frame.stream_id;
        let Some(st_recv_lane) = self.streams.get(&id).map(|s| s.recv_lane) else {
            if self.opening_streams.contains_key(&id) {
                self.reject_open(id, CancelCode::ProtocolError, "data before open complete");
            }
            return;
        };
        if !shared_underlying_pipe && arrived_lane != st_recv_lane {
            self.cancel_stream_by_id(
                id,
                CancelCode::ProtocolError,
                "data arrived on wrong lane",
                true,
            );
            return;
        }

        let more = (frame.flags & flags::MORE) != 0;
        let fin = (frame.flags & flags::FIN) != 0;
        if more && fin {
            self.cancel_stream_by_id(
                id,
                CancelCode::ProtocolError,
                "data frame cannot set both MORE and FIN",
                true,
            );
            return;
        }

        let len = frame.payload.len();
        let max_msg = self.max_message_bytes;
        let max_stream_recv = self.max_stream_recv_bytes;
        let max_session_reassembly = self.max_session_reassembly_bytes;
        let max_session_recv = self.max_session_recv_bytes;
        let would_overflow_reasm = self.would_overflow_reassembly(len);
        let would_overflow_sess = self.would_overflow_session_recv(len);
        let attached_limit = self.attached_message_limit();
        let session_messages_exhausted = self.session_messages_exhausted();
        let queue_full = |queued: usize, limit: usize| {
            queued >= limit || (queued >= MAX_PENDING_MESSAGES && session_messages_exhausted)
        };

        let mut cancel_req: Option<(CancelCode, &'static str)> = None;
        let mut credit_frame: Option<Bytes> = None;
        let mut retire_closed = false;

        if let Some(st) = self.streams.get_mut(&id) {
            if !matches!(
                st.lifecycle,
                StreamLifecycle::Active {
                    remote: RemoteStreamState::Open,
                    ..
                }
            ) {
                return;
            }

            // Pure FIN (0-byte end-of-stream) when not mid-fragment.
            if !more && fin && len == 0 && st.partial.is_none() {
                retire_closed = mark_remote_ended(st);
                st.recv_notify.notify_waiters();
            } else {
                let partial_bytes = st.partial.as_ref().map_or(0, |p| p.bytes);
                let next_msg_bytes = partial_bytes.saturating_add(len);
                if next_msg_bytes > max_msg {
                    cancel_req = Some((
                        CancelCode::MessageTooLarge,
                        "message exceeds maxMessageBytes",
                    ));
                } else if more {
                    if would_overflow_reasm
                        || st
                            .recv_buffered
                            .saturating_add(st.bypass_buffered)
                            .saturating_add(next_msg_bytes)
                            > max_stream_recv
                        || would_overflow_sess
                    {
                        cancel_req = Some((CancelCode::Overflow, "receive buffer overflow"));
                    } else {
                        if len > 0 {
                            let part = st
                                .partial
                                .get_or_insert_with(|| FragmentBuffer::new(frame.aux));
                            part.append(frame.payload, &mut self.session_reassembly_bytes);
                            st.received_bytes += len as u64;
                        }
                        // Extend credit for an active unpaused fragmented message larger than
                        // initial_stream_window (up to cap + 1) so legitimate large messages
                        // succeed and messages > cap trip OVERFLOW instead of deadlocking.
                        if st.paused.is_none() && st.recv_queue.is_empty() {
                            let cap = max_stream_recv
                                .min(max_session_reassembly)
                                .min(max_session_recv)
                                .min(max_msg);
                            if next_msg_bytes <= cap {
                                let desired = st.consumed_bytes
                                    + (next_msg_bytes.saturating_add(st.recv_window))
                                        .min(cap.saturating_add(1))
                                        as u64;
                                credit_frame = maybe_build_credit(st, desired, self.single_pipe);
                            }
                        }
                    }
                } else {
                    // Final fragment (or single-frame message).
                    let is_bypass = st.partial.is_none()
                        && st
                            .paused
                            .as_ref()
                            .and_then(|p| p.bypass.as_ref())
                            .is_some_and(|pred| pred(&frame.payload, frame.aux));
                    let has_partial = st.partial.is_some();

                    let overflow_partial = has_partial
                        && (next_msg_bytes > max_stream_recv
                            || next_msg_bytes > max_session_reassembly
                            || would_overflow_sess);
                    let overflow_bypass = is_bypass
                        && (queue_full(st.bypass_queue.len(), attached_limit)
                            || st
                                .recv_buffered
                                .saturating_add(st.bypass_buffered)
                                .saturating_add(next_msg_bytes)
                                > max_stream_recv
                            || would_overflow_sess);
                    let overflow_queue = !is_bypass
                        && (queue_full(st.recv_queue.len(), st.recv_message_limit(attached_limit))
                            || st
                                .recv_buffered
                                .saturating_add(st.bypass_buffered)
                                .saturating_add(next_msg_bytes)
                                > max_stream_recv
                            || would_overflow_sess);

                    if overflow_partial || overflow_bypass || overflow_queue {
                        cancel_req = Some((CancelCode::Overflow, "receive buffer overflow"));
                    } else {
                        let aux = st.partial.as_ref().map_or(frame.aux, |p| p.aux);
                        let msg = match st.partial.take() {
                            Some(part) => {
                                part.finish(frame.payload, &mut self.session_reassembly_bytes)
                            }
                            None => frame.payload,
                        };
                        st.received_bytes += len as u64;
                        let msg_len = msg.len();
                        self.session_recv_messages += 1;
                        if is_bypass {
                            st.bypass_queue.push_back(InboundMessage { data: msg, aux });
                            st.bypass_buffered += msg_len;
                            self.session_recv_bytes += msg_len;
                        } else {
                            st.recv_queue.push_back(InboundMessage { data: msg, aux });
                            st.recv_buffered += msg_len;
                            self.session_recv_bytes += msg_len;
                        }
                        if fin {
                            retire_closed = mark_remote_ended(st);
                        }
                        st.recv_notify.notify_waiters();
                    }
                }
            }
        }

        if let Some((code, reason)) = cancel_req {
            self.cancel_stream_by_id(id, code, reason, true);
            return;
        }
        if let Some(st) = self.streams.get(&id) {
            self.record_peak(
                st.recv_buffered + st.bypass_buffered + st.partial.as_ref().map_or(0, |p| p.bytes),
                0,
            );
        }
        if let Some(cf) = credit_frame {
            self.push_control_frame(cf);
        }
        if retire_closed {
            self.streams.remove(&id);
            self.terminal_streams.insert(id, StreamLifecycle::Closed);
        }
    }

    fn handle_cancel(&mut self, frame: DecodedFrame) {
        let id = frame.stream_id;
        let code = CancelCode::from_u8((frame.aux & 0xff) as u8);
        let reason = decode_cancel_reason(&frame.payload);

        if self.streams.contains_key(&id) {
            self.cancel_stream_by_id(id, code, &reason, false);
            return;
        }
        if self.discard_opening(id) {
            self.record_peer_id_seen(id);
            return;
        }
        // Cancel arrived before OPEN: mark seen so late OPEN is ignored and watermark advances.
        if (id & 1) == self.peer_parity && !self.has_seen_peer_id(id) {
            self.record_peer_id_seen(id);
        }
    }

    fn handle_credit(&mut self, frame: DecodedFrame) {
        let id = frame.stream_id;
        if !self.streams.contains_key(&id) {
            return;
        }
        let Some(cumulative) = decode_credit_payload(&frame.payload) else {
            self.cancel_stream_by_id(
                id,
                CancelCode::ProtocolError,
                "malformed credit frame",
                true,
            );
            return;
        };
        let became_sendable = if let Some(st) = self.streams.get_mut(&id) {
            if matches!(st.lifecycle, StreamLifecycle::Active { .. }) && cumulative > st.peer_credit
            {
                st.peer_credit = cumulative;
                st.write_notify.notify_waiters();
                st.has_sendable_frame()
            } else {
                false
            }
        } else {
            false
        };
        if became_sendable {
            self.enqueue_ready(id);
        }
    }

    fn handle_ping(&mut self, frame: DecodedFrame) {
        let is_pong = (frame.flags & flags::PONG) != 0;
        if !is_pong {
            if frame.payload.len() > 64 {
                self.close("oversized ping payload");
                return;
            }
            if let Ok(pong) =
                encode_frame(FrameType::Ping, flags::PONG, 0, frame.aux, &frame.payload)
            {
                self.push_control_frame(pong);
            }
            return;
        }
        if let Some(pending) = self.pending_pings.remove(&frame.aux) {
            let _ = pending.reply.send(Ok(pending.sent_at.elapsed()));
        }
    }

    fn handle_session_msg(&mut self, frame: DecodedFrame) {
        let more = (frame.flags & flags::MORE) != 0;
        let len = frame.payload.len();
        let next_total = self
            .session_message
            .as_ref()
            .map_or(0, |p| p.bytes)
            .saturating_add(len);
        if next_total > self.max_message_bytes {
            self.close("session message exceeds maxMessageBytes");
            return;
        }
        if self.would_overflow_session_recv(len) {
            self.close("session message receive buffer overflow");
            return;
        }
        if more {
            if self.would_overflow_reassembly(len) {
                self.close("session message reassembly overflow");
                return;
            }
            let part = self
                .session_message
                .get_or_insert_with(|| FragmentBuffer::new(frame.aux));
            part.append(frame.payload, &mut self.session_reassembly_bytes);
            self.record_peak(0, 0);
            return;
        }
        self.record_peak(0, len);
        let msg = match self.session_message.take() {
            Some(part) => part.finish(frame.payload, &mut self.session_reassembly_bytes),
            None => frame.payload,
        };
        if let Some(tx) = self.session_msg_tx.as_ref() {
            let Some(budget) = self.reserve_delivery(msg.len()) else {
                self.close("session message receive buffer overflow");
                return;
            };
            if let Err(mpsc::error::TrySendError::Full(_)) = tx.try_send((msg, budget)) {
                self.close("session message queue full");
            }
        }
    }
}

fn mark_remote_ended(st: &mut StreamEntry) -> bool {
    let StreamLifecycle::Active { local, remote } = st.lifecycle else {
        return false;
    };
    if remote != RemoteStreamState::Open {
        return false;
    }
    if !st.recv_queue.is_empty() || !st.bypass_queue.is_empty() {
        st.lifecycle = StreamLifecycle::Active {
            local,
            remote: RemoteStreamState::Draining,
        };
        false
    } else if local == LocalStreamState::Ended {
        st.lifecycle = StreamLifecycle::Closed;
        true
    } else {
        st.lifecycle = StreamLifecycle::Active {
            local,
            remote: RemoteStreamState::Ended,
        };
        false
    }
}

fn maybe_build_credit(st: &mut StreamEntry, desired: u64, single_pipe: bool) -> Option<Bytes> {
    if !matches!(
        st.lifecycle,
        StreamLifecycle::Active {
            remote: RemoteStreamState::Open,
            ..
        }
    ) {
        return None;
    }
    if desired <= st.advertised_credit {
        return None;
    }
    // A dedicated control lane can return credit while SCTP is still
    // delivering bulk data. Waiting for half a window makes the sender
    // stop in bursts after packet loss. Coalesce small fragments as usual.
    let threshold = (st.recv_window >> 1).max(1) as u64;
    let threshold = if !single_pipe && st.recv_lane == LaneClass::Bulk {
        threshold.min(crate::MAX_FRAME_PAYLOAD as u64)
    } else {
        threshold
    };
    let remaining = st.advertised_credit.saturating_sub(st.received_bytes);
    let low_remain = (st.recv_window >> 2).max(1) as u64;
    if desired - st.advertised_credit >= threshold || remaining <= low_remain {
        st.advertised_credit = desired;
        return encode_frame(
            FrameType::Credit,
            0,
            st.id,
            0,
            &encode_credit_payload(desired),
        )
        .ok();
    }
    None
}

/// Sans-IO L1 multiplexer engine driven directly by an L0 transport task or
/// fused in-memory with `net-rtc`'s `str0m` event loop.
pub struct MuxEngine {
    inner: Arc<Mutex<MuxInner>>,
    wake_driver: Arc<Notify>,
    bulk_sent_in_burst: usize,
}

impl MuxEngine {
    /// Creates a new sans-IO `(MuxEngine, Multiplexer)` pair along with the
    /// incoming-stream and session-message receivers.
    pub fn new(
        opts: MuxOptions,
    ) -> Result<
        (
            Self,
            Multiplexer,
            MuxReceiver<MuxStream>,
            MuxReceiver<Bytes>,
        ),
        HublinkError,
    > {
        let (incoming_tx, incoming_rx) = mpsc::channel(opts.max_concurrent_streams.max(1));
        let (session_msg_tx, session_msg_rx) = mpsc::channel(MAX_PENDING_MESSAGES);
        let (closed_tx, closed_rx) = watch::channel(None);
        let inner = Arc::new(Mutex::new(MuxInner::new(
            opts,
            incoming_tx,
            session_msg_tx,
            closed_tx,
        )?));
        let wake_driver = Arc::new(Notify::new());
        let engine = Self {
            inner: inner.clone(),
            wake_driver: wake_driver.clone(),
            bulk_sent_in_burst: 0,
        };
        let mux = Multiplexer {
            inner,
            wake_driver,
            closed_rx,
        };
        Ok((
            engine,
            mux,
            MuxReceiver(incoming_rx),
            MuxReceiver(session_msg_rx),
        ))
    }

    pub fn wake_handle(&self) -> Arc<Notify> {
        self.wake_driver.clone()
    }

    pub fn is_closed(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.phase == MuxPhase::Closed
    }

    pub fn close_reason(&self) -> Option<String> {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.close_reason.clone()
    }

    /// Feeds one decoded-from-L2 (or raw L1-only) frame arriving on `arrived_lane`.
    pub fn handle_incoming(
        &mut self,
        arrived_lane: LaneClass,
        raw: Bytes,
        shared_underlying_pipe: bool,
    ) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.handle_incoming(
            arrived_lane,
            raw,
            shared_underlying_pipe,
            &self.inner,
            &self.wake_driver,
        );
    }

    /// Resets the single-pipe bulk burst counter (call after yielding to the executor).
    pub fn reset_bulk_burst(&mut self) {
        self.bulk_sent_in_burst = 0;
    }

    /// Polls the next outbound L1 plaintext frame respecting lane writability,
    /// strict priority, round-robin fairness, and per-stream flow credits.
    pub fn poll_outbound(&mut self, lane_writable: [bool; 3]) -> PollOutbound {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.poll_next_frame(lane_writable, &mut self.bulk_sent_in_burst)
    }

    /// Commits a frame's FIN / `send()` completion after the transport accepted it.
    pub fn commit_frame(&mut self, commit: FrameCommit) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.commit_frame(commit);
    }

    /// Rejects a frame's `send()` promise if the transport send failed.
    pub fn fail_frame(&mut self, commit: FrameCommit, reason: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.fail_frame(commit, reason);
    }

    /// Notifies the multiplexer that the underlying transport closed.
    pub fn on_transport_closed(&mut self, reason: &str) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.close(reason);
    }
}

/// Cloneable application handle to a running hublink L1 Multiplexer.
#[derive(Clone)]
pub struct Multiplexer {
    inner: Arc<Mutex<MuxInner>>,
    wake_driver: Arc<Notify>,
    closed_rx: watch::Receiver<Option<String>>,
}

impl Multiplexer {
    pub fn role(&self) -> Role {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).role
    }

    pub fn is_single_pipe(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .single_pipe
    }

    pub fn is_closed(&self) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).phase == MuxPhase::Closed
    }

    pub fn peer_goaway(&self) -> Option<String> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .peer_goaway
            .clone()
    }

    pub fn stats(&self) -> MuxStats {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).stats()
    }

    /// Opens a new outbound L1 stream.
    pub fn open_stream(&self, opts: OpenStreamOptions) -> Result<MuxStream, HublinkError> {
        let stream = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.open_stream(opts, &self.inner, &self.wake_driver)?
        };
        self.wake_driver.notify_one();
        Ok(stream)
    }

    /// Sends a session-level control message (`stream_id = 0`) on the control lane.
    pub fn send_session_message(&self, msg: &[u8]) -> Result<(), HublinkError> {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            match guard.phase {
                MuxPhase::Open => {}
                MuxPhase::Closing => return Err(HublinkError::MuxClosing),
                MuxPhase::Closed => {
                    return Err(HublinkError::MuxClosed(
                        guard
                            .close_reason
                            .clone()
                            .unwrap_or_else(|| "closed".into()),
                    ));
                }
            }
            let frames = fragment_message(
                FrameType::SessionMsg,
                0,
                0,
                msg,
                guard.max_payload,
                false,
                guard.max_message_bytes,
            )?;
            for frame in frames {
                guard.push_control_frame(frame);
            }
        }
        self.wake_driver.notify_one();
        Ok(())
    }

    /// Sends a PING on the control lane and resolves with the measured RTT.
    pub async fn ping(&self, payload: &[u8], timeout: Duration) -> Result<Duration, HublinkError> {
        if payload.len() > 64 {
            return Err(HublinkError::PingPayloadTooLarge);
        }
        let (seq, rx) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            match guard.phase {
                MuxPhase::Open => {}
                MuxPhase::Closing => return Err(HublinkError::MuxClosing),
                MuxPhase::Closed => {
                    return Err(HublinkError::MuxClosed(
                        guard
                            .close_reason
                            .clone()
                            .unwrap_or_else(|| "closed".into()),
                    ));
                }
            }
            let seq = guard.next_ping_id;
            guard.next_ping_id = if seq == u32::MAX { 1 } else { seq + 1 };
            let frame = encode_frame(FrameType::Ping, 0, 0, seq, payload)?;
            let (tx, rx) = oneshot::channel();
            guard.pending_pings.insert(
                seq,
                PendingPing {
                    sent_at: Instant::now(),
                    reply: tx,
                },
            );
            guard.push_control_frame(frame);
            (seq, rx)
        };
        self.wake_driver.notify_one();

        let timeout_ms = timeout.as_millis() as u64;
        if timeout.is_zero() {
            return rx
                .await
                .unwrap_or_else(|_| Err(HublinkError::MuxClosed("closed".into())));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(HublinkError::MuxClosed("closed".into())),
            Err(_) => {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.pending_pings.remove(&seq);
                Err(HublinkError::PingTimeout { seq, timeout_ms })
            }
        }
    }

    /// Sends GOAWAY on the control lane and closes the multiplexer immediately or
    /// after `grace` so transports that drop buffered data on close can flush it.
    pub fn goaway(&self, code: u16, reason: &str, grace: Duration) {
        self.begin_close(code, reason, grace, false);
    }

    /// Invalidate streams immediately while the authenticated GOAWAY can
    /// still reach a device revoking itself. No application work may drain.
    pub fn revoke(&self, reason: &str, grace: Duration) {
        self.begin_close(0, reason, grace, true);
    }

    fn begin_close(&self, code: u16, reason: &str, grace: Duration, revoke: bool) {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if guard.phase == MuxPhase::Closed || (!revoke && guard.phase != MuxPhase::Open) {
                return;
            }
            guard.phase = MuxPhase::Closing;
            if revoke {
                guard.abort_streams(reason);
            }
            let last_id = guard.last_accepted_peer_stream_id;
            if let Ok(frame) = encode_frame(
                FrameType::Goaway,
                0,
                0,
                last_id,
                &encode_goaway_payload(code, reason),
            ) {
                guard.push_control_frame(frame);
            }
        }
        self.wake_driver.notify_one();

        let mux = self.clone();
        let close_reason = reason.to_string();
        tokio::spawn(async move {
            if grace.is_zero() {
                tokio::task::yield_now().await;
            } else {
                tokio::time::sleep(grace).await;
            }
            mux.close(&close_reason);
        });
    }

    /// Closes the multiplexer immediately.
    pub fn close(&self, reason: &str) {
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.close(reason);
        }
        self.wake_driver.notify_one();
    }

    /// Waits until the multiplexer closes and returns the close reason.
    pub async fn wait_closed(&self) -> String {
        let mut rx = self.closed_rx.clone();
        loop {
            if let Some(reason) = rx.borrow().clone() {
                return reason;
            }
            if rx.changed().await.is_err() {
                return "closed".to_string();
            }
        }
    }

    /// Spawns an L1-only (unencrypted) multiplexer directly over an L0 transport
    /// (for local stdio or raw socket/memory channels).
    pub fn spawn_l1_only(
        l0: L0Transport,
        mut opts: MuxOptions,
    ) -> Result<(Self, MuxReceiver<MuxStream>, MuxReceiver<Bytes>), HublinkError> {
        opts.single_pipe = opts.single_pipe || l0.sender.is_single_pipe();
        opts.max_frame_bytes = opts.max_frame_bytes.min(l0.sender.max_message());
        let (engine, mux, incoming_rx, session_msg_rx) = MuxEngine::new(opts)?;
        spawn_l0_mux_driver(l0, engine, None, None);
        Ok((mux, incoming_rx, session_msg_rx))
    }
}

/// Spawns the background tokio driver bridging an `L0Transport` and a `MuxEngine`
/// with optional L2 `PerLaneCiphers` encryption and optional pre-queued handshake
/// pipelined frames.
pub(crate) fn spawn_l0_mux_driver(
    mut l0: L0Transport,
    mut engine: MuxEngine,
    mut ciphers: Option<PerLaneCiphers>,
    pre_queued: Option<[BoundedLaneQueue; 3]>,
) {
    let shared_underlying_pipe = l0.sender.is_single_pipe();
    let max_wire = l0.sender.max_message();
    let wake = engine.wake_handle();

    tokio::spawn(async move {
        let mut lane_writable = [true; 3];
        let mut pending_wire: [Option<(Bytes, Option<FrameCommit>)>; 3] = [None, None, None];

        // Drain any frames pipelined right behind Noise msg1/msg2 before reading new L0 events.
        if let Some(mut queues) = pre_queued {
            for lane in LaneClass::ALL {
                while let Some(raw) = queues[lane.index()].pop() {
                    if !deliver_wire_to_engine(
                        &mut engine,
                        &mut ciphers,
                        lane,
                        raw,
                        shared_underlying_pipe,
                    ) {
                        l0.sender
                            .close(&engine.close_reason().unwrap_or_else(|| "closed".into()));
                        return;
                    }
                }
            }
        }

        loop {
            if engine.is_closed() {
                l0.sender
                    .close(&engine.close_reason().unwrap_or_else(|| "closed".into()));
                break;
            }

            let notified = wake.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            // Flush before waiting so we never miss work enqueued concurrently.
            if !flush_outbound(
                &l0,
                &mut engine,
                &mut ciphers,
                &mut lane_writable,
                &mut pending_wire,
                max_wire,
            )
            .await
            {
                l0.sender
                    .close(&engine.close_reason().unwrap_or_else(|| "closed".into()));
                break;
            }

            if engine.is_closed() {
                l0.sender
                    .close(&engine.close_reason().unwrap_or_else(|| "closed".into()));
                break;
            }

            tokio::select! {
                biased;
                ev = l0.events.recv() => {
                    match ev {
                        Some(L0Event::Message { lane, payload, .. }) => {
                            if !deliver_wire_to_engine(
                                &mut engine,
                                &mut ciphers,
                                lane,
                                payload,
                                shared_underlying_pipe,
                            ) {
                                l0.sender.close(&engine.close_reason().unwrap_or_else(|| "closed".into()));
                                break;
                            }
                        }
                        Some(L0Event::Drain { lane }) => {
                            if shared_underlying_pipe {
                                lane_writable = [true; 3];
                            } else {
                                lane_writable[lane.index()] = true;
                            }
                        }
                        Some(L0Event::Closed { reason }) => {
                            l0.sender.close(&reason);
                            engine.on_transport_closed(&reason);
                            break;
                        }
                        None => {
                            l0.sender.close("transport closed");
                            engine.on_transport_closed("transport closed");
                            break;
                        }
                    }
                }
                _ = notified => {}
            }
        }
    });
}

fn deliver_wire_to_engine(
    engine: &mut MuxEngine,
    ciphers: &mut Option<PerLaneCiphers>,
    arrived_lane: LaneClass,
    wire: Bytes,
    shared_underlying_pipe: bool,
) -> bool {
    if let Some(c) = ciphers.as_mut() {
        let expected = if shared_underlying_pipe {
            None
        } else {
            Some(arrived_lane)
        };
        match c.decrypt_lane_frame(expected, &wire) {
            Ok((lane, plain)) => {
                // Note: encrypted transport demuxes lane tags even on single-pipe,
                // so pass `shared_underlying_pipe = false` (matching wrapEncryptedTransport
                // -> Multiplexer where each decrypted lane delivers to its own lane handler!).
                engine.handle_incoming(lane, plain, false);
                !engine.is_closed()
            }
            Err(err) => {
                engine.on_transport_closed(&err.to_string());
                false
            }
        }
    } else {
        engine.handle_incoming(arrived_lane, wire, shared_underlying_pipe);
        !engine.is_closed()
    }
}

async fn flush_outbound(
    l0: &L0Transport,
    engine: &mut MuxEngine,
    ciphers: &mut Option<PerLaneCiphers>,
    lane_writable: &mut [bool; 3],
    pending_wire: &mut [Option<(Bytes, Option<FrameCommit>)>; 3],
    max_wire: usize,
) -> bool {
    let single = l0.sender.is_single_pipe();
    engine.reset_bulk_burst();

    // First retry any single-slot already-encrypted pending wire frames so Noise
    // nonces are never reordered or dropped on WouldBlock.
    for lane in LaneClass::ALL {
        let idx = lane.index();
        let w_idx = if single { 0 } else { idx };
        if !lane_writable[w_idx] {
            continue;
        }
        if let Some((wire, commit)) = pending_wire[idx].take() {
            match l0.sender.try_send(lane, wire.clone()) {
                SendOutcome::Sent => {
                    if let Some(c) = commit {
                        engine.commit_frame(c);
                    }
                }
                SendOutcome::Backpressured => {
                    if let Some(c) = commit {
                        engine.commit_frame(c);
                    }
                    lane_writable[w_idx] = false;
                }
                SendOutcome::WouldBlock => {
                    pending_wire[idx] = Some((wire, commit));
                    lane_writable[w_idx] = false;
                }
                SendOutcome::Closed => {
                    if let Some(c) = commit {
                        engine.fail_frame(c, "transport closed");
                    }
                    engine.on_transport_closed("transport closed");
                    return false;
                }
            }
        }
    }

    loop {
        let effective_writable = [
            lane_writable[0] && pending_wire[0].is_none(),
            lane_writable[if single { 0 } else { 1 }] && pending_wire[1].is_none(),
            lane_writable[if single { 0 } else { 2 }] && pending_wire[2].is_none(),
        ];

        match engine.poll_outbound(effective_writable) {
            PollOutbound::None => return true,
            PollOutbound::YieldBulk => {
                // Only the outer loop polls incoming frames. Give it a turn
                // between bursts, even on a continuously writable transport.
                // Another burst must also run if the peer stays silent.
                tokio::task::yield_now().await;
                engine.wake_driver.notify_one();
                return true;
            }
            PollOutbound::Frame {
                lane,
                frame,
                commit,
            } => {
                let wire = match ciphers.as_mut() {
                    Some(c) => match c.encrypt_lane_frame(lane, &frame, max_wire) {
                        Ok(w) => w,
                        Err(err) => {
                            let msg = err.to_string();
                            if let Some(c) = commit {
                                engine.fail_frame(c, &msg);
                            }
                            engine.on_transport_closed(&msg);
                            return false;
                        }
                    },
                    None => frame,
                };
                let w_idx = if single { 0 } else { lane.index() };
                match l0.sender.try_send(lane, wire.clone()) {
                    SendOutcome::Sent => {
                        if let Some(c) = commit {
                            engine.commit_frame(c);
                        }
                    }
                    SendOutcome::Backpressured => {
                        if let Some(c) = commit {
                            engine.commit_frame(c);
                        }
                        lane_writable[w_idx] = false;
                    }
                    SendOutcome::WouldBlock => {
                        pending_wire[lane.index()] = Some((wire, commit));
                        lane_writable[w_idx] = false;
                    }
                    SendOutcome::Closed => {
                        if let Some(c) = commit {
                            engine.fail_frame(c, "transport closed");
                        }
                        engine.on_transport_closed("transport closed");
                        return false;
                    }
                }
            }
        }
    }
}
