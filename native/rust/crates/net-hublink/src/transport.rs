//! L0 transport abstractions, lane classes, bounded pre-handler queues, and an
//! in-memory 3-lane transport pair for unit and integration testing.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch, Notify, OwnedSemaphorePermit, Semaphore};

/// Minimum `max_message` required by hublink L0 transports (64 KiB).
pub const MIN_MAX_MESSAGE: usize = 65_536;

/// Default bounded byte limit for pre-handler queues (4 MiB).
pub const DEFAULT_PENDING_BYTES: usize = 4 << 20;

/// Maximum queued message count even when messages are empty.
pub const MAX_PENDING_MESSAGES: usize = 4096;

/// Bound the transport queue, including the time before authentication.
/// After dispatch the handshake queue or mux owns its own accounting. A
/// stream retaining a slice must not hold up admission of sibling frames.
pub struct InputBudget {
    lengths: Arc<Semaphore>,
    messages: Arc<Semaphore>,
}
impl Default for InputBudget {
    fn default() -> Self {
        Self {
            lengths: Arc::new(Semaphore::new(DEFAULT_PENDING_BYTES)),
            messages: Arc::new(Semaphore::new(MAX_PENDING_MESSAGES)),
        }
    }
}

#[derive(Debug)]
pub struct InputCredit {
    _length: OwnedSemaphorePermit,
    _count: OwnedSemaphorePermit,
}

impl InputBudget {
    /// Single-pipe readers stop polling the socket until a slot is free.
    /// A frame larger than the entire budget could never obtain a permit.
    pub async fn receive(&self, payload: Bytes) -> Result<L0Event, QueueOverflow> {
        if payload.len() > DEFAULT_PENDING_BYTES {
            return Err(QueueOverflow);
        }
        let credit = InputCredit {
            _length: self
                .lengths
                .clone()
                .acquire_many_owned(payload.len() as u32)
                .await
                .map_err(|_| QueueOverflow)?,
            _count: self
                .messages
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| QueueOverflow)?,
        };
        Ok(L0Event::Message {
            lane: LaneClass::Control,
            payload,
            credit: Some(credit),
        })
    }
}

/// The three ordered, reliable hublink lanes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[repr(u8)]
pub enum LaneClass {
    Control = 0,
    Events = 1,
    Bulk = 2,
}

impl LaneClass {
    pub const ALL: [LaneClass; 3] = [LaneClass::Control, LaneClass::Events, LaneClass::Bulk];

    #[inline]
    pub const fn id(self) -> u8 {
        self as u8
    }

    #[inline]
    pub const fn index(self) -> usize {
        self as usize
    }

    #[inline]
    pub const fn from_id(id: u8) -> Option<Self> {
        match id {
            0 => Some(Self::Control),
            1 => Some(Self::Events),
            2 => Some(Self::Bulk),
            _ => None,
        }
    }

    #[inline]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Control => "control",
            Self::Events => "events",
            Self::Bulk => "bulk",
        }
    }

    #[inline]
    pub fn from_label(label: &str) -> Option<Self> {
        match label {
            "control" => Some(Self::Control),
            "events" => Some(Self::Events),
            "bulk" => Some(Self::Bulk),
            _ => None,
        }
    }
}

/// Identifies the concrete L0 transport kind.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TransportKind {
    Stdio,
    Socket,
    Ssh,
    Memory,
    Rtc,
    Wss,
    Custom(String),
}

impl TransportKind {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Stdio => "stdio",
            Self::Socket => "socket",
            Self::Ssh => "ssh",
            Self::Memory => "memory",
            Self::Rtc => "rtc",
            Self::Wss => "wss",
            Self::Custom(s) => s.as_str(),
        }
    }
}

/// Bounded message queue protecting pre-handler and pre-resume lanes against both
/// byte floods and empty-frame floods.
#[derive(Debug)]
pub struct BoundedLaneQueue {
    queue: VecDeque<Bytes>,
    bytes: usize,
    max_bytes: usize,
    max_messages: usize,
}

/// Error returned when a [`BoundedLaneQueue`] exceeds its byte or message count cap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueOverflow;

impl BoundedLaneQueue {
    pub fn new(max_bytes: usize, max_messages: usize) -> Self {
        Self {
            queue: VecDeque::new(),
            bytes: 0,
            max_bytes,
            max_messages,
        }
    }

    pub fn push(&mut self, msg: Bytes) -> Result<(), QueueOverflow> {
        if self.queue.len() >= self.max_messages
            || self.bytes.saturating_add(msg.len()) > self.max_bytes
        {
            return Err(QueueOverflow);
        }
        self.bytes += msg.len();
        self.queue.push_back(msg);
        Ok(())
    }

    pub fn pop(&mut self) -> Option<Bytes> {
        let msg = self.queue.pop_front()?;
        self.bytes = self.bytes.saturating_sub(msg.len());
        Some(msg)
    }

    pub fn len(&self) -> usize {
        self.queue.len()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    pub fn buffered_bytes(&self) -> usize {
        self.bytes
    }

    pub fn clear(&mut self) {
        self.queue.clear();
        self.bytes = 0;
    }
}

/// Outbound result of attempting to push a single wire message onto an L0 lane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendOutcome {
    /// Accepted and the lane remains below its high-water mark.
    Sent,
    /// Accepted, but the lane reached or exceeded its high-water mark; pause
    /// sending on this lane until the lane signals drain.
    Backpressured,
    /// The lane's buffer could not accept this message right now (caller must
    /// keep the exact encrypted wire bytes and retry after drain).
    WouldBlock,
    /// Transport is closed.
    Closed,
}

/// Inbound event produced by an L0 transport for the upper layer (L2/L1).
#[derive(Debug)]
pub enum L0Event {
    Message {
        lane: LaneClass,
        payload: Bytes,
        credit: Option<InputCredit>,
    },
    Drain {
        lane: LaneClass,
    },
    Closed {
        reason: String,
    },
}

/// Handle to send wire frames onto an L0 transport and close it.
pub trait L0Sender: Send + Sync {
    fn kind(&self) -> &TransportKind;
    fn max_message(&self) -> usize;
    fn is_single_pipe(&self) -> bool;
    fn try_send(&self, lane: LaneClass, msg: Bytes) -> SendOutcome;
    fn close(&self, reason: &str);
}

/// An L0 transport split into a shared sender handle and a single-consumer
/// event stream (messages, drain signals, close notification).
pub struct L0Transport {
    pub sender: Arc<dyn L0Sender>,
    pub events: mpsc::UnboundedReceiver<L0Event>,
}

/// Configuration for an in-memory 3-lane (or single-pipe) transport pair.
#[derive(Debug, Clone)]
pub struct MemoryTransportConfig {
    pub max_message: usize,
    pub single_pipe: bool,
    pub high_water_mark: usize,
    pub low_water_mark: usize,
}

impl Default for MemoryTransportConfig {
    fn default() -> Self {
        Self {
            max_message: 262_144,
            single_pipe: false,
            high_water_mark: 1 << 20,
            low_water_mark: 256 << 10,
        }
    }
}

struct MemoryEndSender {
    kind: TransportKind,
    max_message: usize,
    single_pipe: bool,
    high_water_mark: usize,
    low_water_mark: usize,
    peer_tx: mpsc::UnboundedSender<L0Event>,
    self_tx: mpsc::UnboundedSender<L0Event>,
    closed: Arc<AtomicBool>,
    close_tx: watch::Sender<Option<String>>,
    buffered: [AtomicUsize; 3],
    paused: [AtomicBool; 3],
    notify_drain: Arc<Notify>,
}

impl MemoryEndSender {
    fn deliver_accounting(&self, lane: LaneClass, bytes: usize) {
        let idx = if self.single_pipe { 0 } else { lane.index() };
        let prev = self.buffered[idx].fetch_sub(
            bytes.min(self.buffered[idx].load(Ordering::Relaxed)),
            Ordering::AcqRel,
        );
        let now = prev.saturating_sub(bytes);
        if now <= self.low_water_mark && self.paused[idx].swap(false, Ordering::AcqRel) {
            let _ = self.self_tx.send(L0Event::Drain {
                lane: if self.single_pipe {
                    LaneClass::Control
                } else {
                    lane
                },
            });
            self.notify_drain.notify_waiters();
        }
    }
}

impl L0Sender for MemoryEndSender {
    fn kind(&self) -> &TransportKind {
        &self.kind
    }

    fn max_message(&self) -> usize {
        self.max_message
    }

    fn is_single_pipe(&self) -> bool {
        self.single_pipe
    }

    fn try_send(&self, lane: LaneClass, msg: Bytes) -> SendOutcome {
        if self.closed.load(Ordering::Acquire) {
            return SendOutcome::Closed;
        }
        let wire_lane = if self.single_pipe {
            LaneClass::Control
        } else {
            lane
        };
        let len = msg.len();
        let idx = wire_lane.index();
        let after = self.buffered[idx].fetch_add(len, Ordering::AcqRel) + len;
        if self
            .peer_tx
            .send(L0Event::Message {
                lane: wire_lane,
                payload: msg,
                credit: None,
            })
            .is_err()
        {
            self.closed.store(true, Ordering::Release);
            return SendOutcome::Closed;
        }
        // In-memory channel delivers immediately; simulate transient accounting cleanly.
        self.deliver_accounting(wire_lane, len);
        if after >= self.high_water_mark && !self.paused[idx].swap(true, Ordering::AcqRel) {
            // Re-check immediately after delivery accounting.
            if self.buffered[idx].load(Ordering::Acquire) <= self.low_water_mark {
                self.paused[idx].store(false, Ordering::Release);
                return SendOutcome::Sent;
            }
            return SendOutcome::Backpressured;
        }
        SendOutcome::Sent
    }

    fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let r = if reason.is_empty() {
            "closed".to_string()
        } else {
            reason.to_string()
        };
        let _ = self.close_tx.send(Some(r.clone()));
        let _ = self.self_tx.send(L0Event::Closed { reason: r.clone() });
        let _ = self.peer_tx.send(L0Event::Closed { reason: r });
    }
}

/// Creates a connected pair of in-memory L0 transports (client and server).
pub fn memory_transport_pair(cfg: MemoryTransportConfig) -> (L0Transport, L0Transport) {
    let (c_tx, c_rx) = mpsc::unbounded_channel();
    let (s_tx, s_rx) = mpsc::unbounded_channel();
    let (c_close_tx, _c_close_rx) = watch::channel(None);
    let (s_close_tx, _s_close_rx) = watch::channel(None);

    let client_sender = Arc::new(MemoryEndSender {
        kind: TransportKind::Memory,
        max_message: cfg.max_message,
        single_pipe: cfg.single_pipe,
        high_water_mark: cfg.high_water_mark,
        low_water_mark: cfg.low_water_mark,
        peer_tx: s_tx.clone(),
        self_tx: c_tx.clone(),
        closed: Arc::new(AtomicBool::new(false)),
        close_tx: c_close_tx,
        buffered: [
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ],
        paused: [
            AtomicBool::new(false),
            AtomicBool::new(false),
            AtomicBool::new(false),
        ],
        notify_drain: Arc::new(Notify::new()),
    });

    let server_sender = Arc::new(MemoryEndSender {
        kind: TransportKind::Memory,
        max_message: cfg.max_message,
        single_pipe: cfg.single_pipe,
        high_water_mark: cfg.high_water_mark,
        low_water_mark: cfg.low_water_mark,
        peer_tx: c_tx,
        self_tx: s_tx,
        closed: Arc::new(AtomicBool::new(false)),
        close_tx: s_close_tx,
        buffered: [
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        ],
        paused: [
            AtomicBool::new(false),
            AtomicBool::new(false),
            AtomicBool::new(false),
        ],
        notify_drain: Arc::new(Notify::new()),
    });

    (
        L0Transport {
            sender: client_sender,
            events: c_rx,
        },
        L0Transport {
            sender: server_sender,
            events: s_rx,
        },
    )
}
