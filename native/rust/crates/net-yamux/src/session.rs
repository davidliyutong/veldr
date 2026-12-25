//! Async HashiCorp yamux v0.1.x multiplexer with LEDBAT 50ms congestion control
//! over any underlying `AsyncRead + AsyncWrite` byte stream.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use bytes::Bytes;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::{oneshot, Notify};
use tokio::task::AbortHandle;

use crate::error::YamuxError;
use crate::frame::{flags, goaway, FrameHeader, FrameType, HEADER_LEN, INITIAL_WINDOW};
use crate::ledbat::LedbatController;

/// Default maximum per-stream receive window (1 MiB).
pub const DEFAULT_MAX_STREAM_WINDOW: u32 = 1 << 20;

/// Default maximum unaccepted incoming streams and in-flight SYNs.
pub const DEFAULT_ACCEPT_BACKLOG: usize = 512;

/// Default keepalive interval (15s, suppressed while incoming frames arrive).
pub const DEFAULT_KEEP_ALIVE: Duration = Duration::from_secs(15);

/// Default write progress and keepalive ping timeout (30s).
pub const DEFAULT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);

/// Default timeout waiting for peer ACK on an opened stream (75s).
pub const DEFAULT_STREAM_OPEN_TIMEOUT: Duration = Duration::from_secs(75);

/// Default timeout before forgetting a half-closed stream (5 minutes).
pub const DEFAULT_STREAM_CLOSE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// How long an orderly close keeps writing what streams had already accepted.
pub const CLOSE_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

/// Monotonic millisecond clock callback (injectable for deterministic tests).
pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;

/// Endpoint role determining stream ID parity (client = odd, server = even).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Client,
    Server,
}

/// Configuration for [`YamuxSession`], matching `backend/shared/proto/yamux.ts`.
#[derive(Clone)]
pub struct Config {
    /// Default per-stream receive window and maximum accepted `T_DATA` payload
    /// length (must be `>= INITIAL_WINDOW`, default 1 MiB).
    pub max_stream_window: u32,
    /// Maximum unaccepted incoming streams and concurrent un-ACKed `SYN`s (default 512).
    pub accept_backlog: usize,
    /// Traffic-aware keepalive interval (`Duration::ZERO` disables; default 15s).
    pub keep_alive: Duration,
    /// Timeout for unanswered keepalive pings and stalled transport writes (default 30s).
    pub write_timeout: Duration,
    /// Timeout for an opened stream not ACKed by peer (`Duration::ZERO` disables; default 75s).
    pub stream_open_timeout: Duration,
    /// Timeout before a half-closed stream is forgotten (`Duration::ZERO` disables; default 5m).
    pub stream_close_timeout: Duration,
    /// Optional monotonic millisecond clock (defaults to process-local `Instant`).
    pub clock: Option<Clock>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            max_stream_window: DEFAULT_MAX_STREAM_WINDOW,
            accept_backlog: DEFAULT_ACCEPT_BACKLOG,
            keep_alive: DEFAULT_KEEP_ALIVE,
            write_timeout: DEFAULT_WRITE_TIMEOUT,
            stream_open_timeout: DEFAULT_STREAM_OPEN_TIMEOUT,
            stream_close_timeout: DEFAULT_STREAM_CLOSE_TIMEOUT,
            clock: None,
        }
    }
}

impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("max_stream_window", &self.max_stream_window)
            .field("accept_backlog", &self.accept_backlog)
            .field("keep_alive", &self.keep_alive)
            .field("write_timeout", &self.write_timeout)
            .field("stream_open_timeout", &self.stream_open_timeout)
            .field("stream_close_timeout", &self.stream_close_timeout)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamPhase {
    Init,
    SynSent,
    SynReceived,
    Established,
    LocalClose,
    RemoteClose,
    Closed,
    Reset,
}

struct StreamEntry {
    phase: StreamPhase,
    recv_window: u32,
    send_window: u64,
    max_window: u32,
    recv_queue: VecDeque<Bytes>,
    queued_bytes: usize,
    unconfirmed: u64,
    needs_ack: bool,
    write_pending: bool,
    pending_fin: bool,
    read_half_alive: bool,
    write_half_alive: bool,
    read_waker: Option<Waker>,
    write_waker: Option<Waker>,
    open_timer: Option<AbortHandle>,
    close_timer: Option<AbortHandle>,
}

impl StreamEntry {
    fn new(phase: StreamPhase) -> Self {
        Self {
            phase,
            recv_window: INITIAL_WINDOW,
            send_window: u64::from(INITIAL_WINDOW),
            max_window: 0,
            recv_queue: VecDeque::new(),
            queued_bytes: 0,
            unconfirmed: 0,
            needs_ack: phase == StreamPhase::SynReceived,
            write_pending: false,
            pending_fin: false,
            read_half_alive: true,
            write_half_alive: true,
            read_waker: None,
            write_waker: None,
            open_timer: None,
            close_timer: None,
        }
    }

    fn send_flags(&mut self) -> u16 {
        if self.phase == StreamPhase::Init {
            self.phase = StreamPhase::SynSent;
            return flags::SYN;
        }
        if self.needs_ack {
            self.needs_ack = false;
            if self.phase == StreamPhase::SynReceived {
                self.phase = StreamPhase::Established;
            }
            return flags::ACK;
        }
        0
    }

    fn is_recv_open(&self) -> bool {
        !matches!(
            self.phase,
            StreamPhase::Reset | StreamPhase::Closed | StreamPhase::RemoteClose
        )
    }

    fn clear_open_timer(&mut self) {
        if let Some(h) = self.open_timer.take() {
            h.abort();
        }
    }

    fn clear_close_timer(&mut self) {
        if let Some(h) = self.close_timer.take() {
            h.abort();
        }
    }

    fn wake_all(&mut self) {
        if let Some(w) = self.read_waker.take() {
            w.wake();
        }
        if let Some(w) = self.write_waker.take() {
            w.wake();
        }
    }
}

struct DetachedStream {
    recv_queue: VecDeque<Bytes>,
    reset: bool,
    read_half_alive: bool,
    write_half_alive: bool,
}

struct WaitingDataFrame {
    stream_id: u32,
    header: [u8; HEADER_LEN],
    body: Bytes,
}

enum OutboundItem {
    Control([u8; HEADER_LEN]),
    Data {
        stream_id: u32,
        header: [u8; HEADER_LEN],
        body: Bytes,
    },
}

enum PingKind {
    User {
        tx: oneshot::Sender<Result<Duration, YamuxError>>,
        start_ms: f64,
    },
    Probe {
        at: u64,
        start_ms: f64,
    },
}

struct SessionState {
    closed: bool,
    close_err: Option<YamuxError>,
    remote_go_away: bool,
    next_id: u32,
    streams: HashMap<u32, StreamEntry>,
    detached: HashMap<u32, DetachedStream>,
    inflight_syns: HashSet<u32>,
    syn_waiters: VecDeque<oneshot::Sender<()>>,
    accept_queue: VecDeque<u32>,
    accept_waiters: VecDeque<oneshot::Sender<Result<u32, YamuxError>>>,
    waiting_data: VecDeque<WaitingDataFrame>,
    wire_queue: VecDeque<OutboundItem>,
    ledbat: LedbatController,
    pings: HashMap<u32, PingKind>,
    next_ping_id: u32,
    last_frame_recv_ms: f64,
    close_waiters: Vec<oneshot::Sender<Option<YamuxError>>>,
    background_tasks: Vec<AbortHandle>,
    writer_task: Option<AbortHandle>,
}

struct SessionCore {
    role: Role,
    config: Config,
    clock: Clock,
    rt: tokio::runtime::Handle,
    state: Mutex<SessionState>,
    writer_notify: Notify,
}

impl SessionCore {
    fn now_ms(&self) -> f64 {
        (self.clock)()
    }

    fn enqueue_control_locked(&self, st: &mut SessionState, header: [u8; HEADER_LEN]) {
        st.wire_queue.push_back(OutboundItem::Control(header));
        self.writer_notify.notify_one();
    }

    fn send_window_update_locked(&self, st: &mut SessionState, id: u32) {
        let Some(entry) = st.streams.get_mut(&id) else {
            return;
        };
        let max_win = self.config.max_stream_window.max(entry.max_window);
        let unconsumed = entry.queued_bytes.min(u32::MAX as usize) as u32;
        let delta = max_win
            .saturating_sub(unconsumed)
            .saturating_sub(entry.recv_window);
        let send_flags = entry.send_flags();
        if delta < max_win / 2 && send_flags == 0 {
            return;
        }
        entry.recv_window = entry.recv_window.saturating_add(delta);
        let hdr = FrameHeader::new(FrameType::WindowUpdate, send_flags, id, delta).encode();
        self.enqueue_control_locked(st, hdr);
    }

    fn establish_locked(st: &mut SessionState, id: u32) {
        if st.inflight_syns.remove(&id) {
            if let Some(waiter) = st.syn_waiters.pop_front() {
                let _ = waiter.send(());
            }
        }
    }

    fn forget_locked(st: &mut SessionState, id: u32, reset: bool) {
        Self::establish_locked(st, id);
        if let Some(mut entry) = st.streams.remove(&id) {
            entry.clear_open_timer();
            entry.clear_close_timer();
            entry.wake_all();
            if entry.read_half_alive || entry.write_half_alive {
                st.detached.insert(
                    id,
                    DetachedStream {
                        recv_queue: entry.recv_queue,
                        reset,
                        read_half_alive: entry.read_half_alive,
                        write_half_alive: entry.write_half_alive,
                    },
                );
            }
        }
    }

    /// Admits waiting data frames according to LEDBAT budget (with single-frame
    /// stream bypass) and schedules trailing `T_PING` probes behind admitted data.
    fn pump_locked(&self, st: &mut SessionState) {
        if st.closed {
            return;
        }
        let mut i = 0;
        let mut admitted_any = false;
        while i < st.waiting_data.len() {
            let sid = st.waiting_data[i].stream_id;
            let (is_reset, stream_unconfirmed) = match st.streams.get(&sid) {
                Some(entry) => (entry.phase == StreamPhase::Reset, entry.unconfirmed),
                None => (true, 0),
            };
            if is_reset {
                st.waiting_data.remove(i);
                continue;
            }
            if !st.ledbat.can_send(stream_unconfirmed) {
                i += 1;
                continue;
            }
            let frame = st.waiting_data.remove(i).expect("index in bounds");
            let wire_bytes = (HEADER_LEN + frame.body.len()) as u64;
            st.ledbat.record_sent(sid, wire_bytes);
            if let Some(entry) = st.streams.get_mut(&sid) {
                entry.unconfirmed = entry.unconfirmed.saturating_add(wire_bytes);
            }
            st.wire_queue.push_back(OutboundItem::Data {
                stream_id: sid,
                header: frame.header,
                body: frame.body,
            });
            admitted_any = true;
        }

        if admitted_any {
            self.writer_notify.notify_one();
        }
        self.probe_locked(st);
    }

    fn probe_locked(&self, st: &mut SessionState) {
        if st.closed {
            return;
        }
        let Some(at) = st.ledbat.maybe_start_probe() else {
            return;
        };
        let ping_id = st.next_ping_id;
        st.next_ping_id = st.next_ping_id.wrapping_add(1);
        let start_ms = self.now_ms();
        st.pings.insert(ping_id, PingKind::Probe { at, start_ms });
        let hdr = FrameHeader::new(FrameType::Ping, flags::SYN, 0, ping_id).encode();
        self.enqueue_control_locked(st, hdr);
    }

    fn emit_fin_locked(self: &Arc<Self>, st: &mut SessionState, id: u32) {
        let mut done = false;
        let mut needs_close_timer = false;
        let Some(entry) = st.streams.get_mut(&id) else {
            return;
        };
        match entry.phase {
            StreamPhase::Init
            | StreamPhase::SynSent
            | StreamPhase::SynReceived
            | StreamPhase::Established => {
                entry.phase = StreamPhase::LocalClose;
                needs_close_timer = !self.config.stream_close_timeout.is_zero();
            }
            StreamPhase::RemoteClose => {
                entry.phase = StreamPhase::Closed;
                done = true;
            }
            StreamPhase::LocalClose | StreamPhase::Closed | StreamPhase::Reset => {
                return;
            }
        }
        let ack_flag = if entry.needs_ack {
            entry.needs_ack = false;
            flags::ACK
        } else {
            0
        };
        entry.clear_open_timer();
        entry.pending_fin = false;
        entry.wake_all();

        let hdr = FrameHeader::new(FrameType::WindowUpdate, flags::FIN | ack_flag, id, 0).encode();
        self.enqueue_control_locked(st, hdr);

        if done {
            Self::forget_locked(st, id, false);
        } else if needs_close_timer {
            let core_weak = Arc::downgrade(self);
            let rt = self.rt.clone();
            let deadline = tokio::time::Instant::now() + self.config.stream_close_timeout;
            let handle = rt
                .spawn(async move {
                    tokio::time::sleep_until(deadline).await;
                    if let Some(core) = core_weak.upgrade() {
                        let mut st = core.state.lock().expect("yamux state poisoned");
                        if let Some(entry) = st.streams.get_mut(&id) {
                            if entry.phase != StreamPhase::Reset {
                                entry.phase = StreamPhase::Closed;
                                Self::forget_locked(&mut st, id, false);
                            }
                        }
                    }
                })
                .abort_handle();
            if let Some(entry) = st.streams.get_mut(&id) {
                entry.close_timer = Some(handle);
            } else {
                handle.abort();
            }
        }
    }

    /// Queues every write a stream has accepted, and the FINs behind them, past
    /// the congestion budget: no acknowledgement will open it after a close. One
    /// frame per stream may wait, which bounds what this adds.
    fn admit_accepted_locked(self: &Arc<Self>, st: &mut SessionState) {
        for frame in std::mem::take(&mut st.waiting_data) {
            if st.streams.contains_key(&frame.stream_id) {
                st.wire_queue.push_back(OutboundItem::Data {
                    stream_id: frame.stream_id,
                    header: frame.header,
                    body: frame.body,
                });
            }
        }
        let finishing: Vec<u32> = st
            .streams
            .iter()
            .filter_map(|(id, entry)| entry.pending_fin.then_some(*id))
            .collect();
        for id in finishing {
            self.emit_fin_locked(st, id);
        }
    }

    /// Ends the session. Without an error the writer outlives it by at most
    /// [`CLOSE_DRAIN_TIMEOUT`] to send what streams had accepted.
    fn shutdown(self: &Arc<Self>, err: Option<YamuxError>) {
        let mut st = self.state.lock().expect("yamux state poisoned");
        if st.closed {
            return;
        }
        st.closed = true;
        st.close_err = err.clone();
        if err.is_none() {
            self.admit_accepted_locked(&mut st);
        } else {
            st.waiting_data.clear();
            st.wire_queue.clear();
            if let Some(writer) = st.writer_task.take() {
                writer.abort();
            }
        }

        let stream_ids: Vec<u32> = st.streams.keys().copied().collect();
        for id in stream_ids {
            if let Some(entry) = st.streams.get_mut(&id) {
                let was_reset = entry.phase == StreamPhase::Reset;
                if !was_reset {
                    entry.phase = StreamPhase::Closed;
                }
                Self::forget_locked(&mut st, id, was_reset);
            }
        }

        st.accept_queue.clear();
        let reject_err = err.clone().unwrap_or(YamuxError::SessionShutdown);
        while let Some(tx) = st.accept_waiters.pop_front() {
            let _ = tx.send(Err(reject_err.clone()));
        }
        for (_, ping) in st.pings.drain() {
            if let PingKind::User { tx, .. } = ping {
                let _ = tx.send(Err(reject_err.clone()));
            }
        }
        while let Some(w) = st.syn_waiters.pop_front() {
            let _ = w.send(());
        }
        for tx in st.close_waiters.drain(..) {
            let _ = tx.send(err.clone());
        }
        for handle in st.background_tasks.drain(..) {
            handle.abort();
        }
        self.writer_notify.notify_waiters();
    }

    async fn ping(self: &Arc<Self>, timeout: Duration) -> Result<Duration, YamuxError> {
        let rx = {
            let mut st = self.state.lock().expect("yamux state poisoned");
            if st.closed {
                return Err(st.close_err.clone().unwrap_or(YamuxError::SessionShutdown));
            }
            let id = st.next_ping_id;
            st.next_ping_id = st.next_ping_id.wrapping_add(1);
            let (tx, rx) = oneshot::channel();
            st.pings.insert(
                id,
                PingKind::User {
                    tx,
                    start_ms: self.now_ms(),
                },
            );
            let hdr = FrameHeader::new(FrameType::Ping, flags::SYN, 0, id).encode();
            self.enqueue_control_locked(&mut st, hdr);
            (id, rx)
        };

        let (ping_id, rx) = rx;
        if timeout.is_zero() {
            rx.await.unwrap_or(Err(YamuxError::SessionShutdown))
        } else {
            match tokio::time::timeout(timeout, rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(YamuxError::SessionShutdown),
                Err(_) => {
                    let mut st = self.state.lock().expect("yamux state poisoned");
                    st.pings.remove(&ping_id);
                    Err(YamuxError::PingTimeout)
                }
            }
        }
    }
}

/// Async HashiCorp yamux v0.1.x multiplexer session with LEDBAT 50ms congestion control.
#[derive(Clone)]
pub struct YamuxSession {
    core: Arc<SessionCore>,
}

impl YamuxSession {
    /// Starts a yamux session over a unified `AsyncRead + AsyncWrite` transport
    /// (Unix socket, TCP stream, `tokio::io::DuplexStream`, etc.).
    pub fn new<T>(conn: T, role: Role, config: Config) -> Result<Self, YamuxError>
    where
        T: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let (reader, writer) = tokio::io::split(conn);
        Self::from_split(reader, writer, role, config)
    }

    /// Starts a yamux session over separate read and write halves (such as
    /// OpenSSH child process `stdout` and `stdin` pipes).
    pub fn from_split<R, W>(
        reader: R,
        writer: W,
        role: Role,
        config: Config,
    ) -> Result<Self, YamuxError>
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        if config.max_stream_window < INITIAL_WINDOW {
            return Err(YamuxError::InvalidConfig(format!(
                "max_stream_window {} below initial window {INITIAL_WINDOW}",
                config.max_stream_window
            )));
        }
        if config.accept_backlog == 0 {
            return Err(YamuxError::InvalidConfig(
                "accept_backlog must be at least 1".to_string(),
            ));
        }

        let origin = Instant::now();
        let clock: Clock = config
            .clock
            .clone()
            .unwrap_or_else(|| Arc::new(move || origin.elapsed().as_secs_f64() * 1000.0));
        let now_ms = (clock)();

        let next_id = match role {
            Role::Client => 1,
            Role::Server => 2,
        };

        let rt = tokio::runtime::Handle::current();
        let core = Arc::new(SessionCore {
            role,
            config,
            clock,
            rt: rt.clone(),
            state: Mutex::new(SessionState {
                closed: false,
                close_err: None,
                remote_go_away: false,
                next_id,
                streams: HashMap::new(),
                detached: HashMap::new(),
                inflight_syns: HashSet::new(),
                syn_waiters: VecDeque::new(),
                accept_queue: VecDeque::new(),
                accept_waiters: VecDeque::new(),
                waiting_data: VecDeque::new(),
                wire_queue: VecDeque::new(),
                ledbat: LedbatController::new(),
                pings: HashMap::new(),
                next_ping_id: 0,
                last_frame_recv_ms: now_ms,
                close_waiters: Vec::new(),
                background_tasks: Vec::new(),
                writer_task: None,
            }),
            writer_notify: Notify::new(),
        });

        let reader_handle = tokio::spawn(reader_loop(reader, core.clone())).abort_handle();
        let writer_handle = tokio::spawn(writer_loop(writer, core.clone())).abort_handle();

        let mut tasks = vec![reader_handle];
        if !core.config.keep_alive.is_zero() {
            let ka_handle = tokio::spawn(keepalive_loop(core.clone())).abort_handle();
            tasks.push(ka_handle);
        }
        {
            let mut st = core.state.lock().expect("yamux state poisoned");
            if st.closed {
                for h in tasks {
                    h.abort();
                }
                if st.close_err.is_some() {
                    writer_handle.abort();
                }
            } else {
                st.background_tasks = tasks;
                st.writer_task = Some(writer_handle);
            }
        }

        Ok(Self { core })
    }

    pub fn client<T>(conn: T, config: Config) -> Result<Self, YamuxError>
    where
        T: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        Self::new(conn, Role::Client, config)
    }

    pub fn server<T>(conn: T, config: Config) -> Result<Self, YamuxError>
    where
        T: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        Self::new(conn, Role::Server, config)
    }

    /// Opens a new bidirectional stream, respecting `accept_backlog` for
    /// in-flight SYNs and sending the initial window update with `SYN`.
    pub async fn open_stream(&self) -> Result<YamuxStream, YamuxError> {
        loop {
            let wait_rx = {
                let mut st = self.core.state.lock().expect("yamux state poisoned");
                if st.closed {
                    return Err(st.close_err.clone().unwrap_or(YamuxError::SessionShutdown));
                }
                if st.remote_go_away {
                    return Err(YamuxError::RemoteGoAway);
                }
                if st.inflight_syns.len() < self.core.config.accept_backlog {
                    let id = st.next_id;
                    if id >= u32::MAX - 1 {
                        return Err(YamuxError::StreamsExhausted);
                    }
                    st.next_id += 2;
                    let mut entry = StreamEntry::new(StreamPhase::Init);
                    if !self.core.config.stream_open_timeout.is_zero() {
                        let core_weak = Arc::downgrade(&self.core);
                        let deadline =
                            tokio::time::Instant::now() + self.core.config.stream_open_timeout;
                        entry.open_timer = Some(
                            tokio::spawn(async move {
                                tokio::time::sleep_until(deadline).await;
                                if let Some(core) = core_weak.upgrade() {
                                    core.shutdown(Some(YamuxError::StreamOpenTimeout));
                                }
                            })
                            .abort_handle(),
                        );
                    }
                    st.streams.insert(id, entry);
                    st.inflight_syns.insert(id);
                    self.core.send_window_update_locked(&mut st, id);
                    return Ok(YamuxStream::new(self.core.clone(), id));
                }
                let (tx, rx) = oneshot::channel();
                st.syn_waiters.push_back(tx);
                rx
            };

            let _ = wait_rx.await;
        }
    }

    /// Accepts the next peer-initiated bidirectional stream and sends `ACK`
    /// with the initial window update.
    pub async fn accept_stream(&self) -> Result<YamuxStream, YamuxError> {
        let rx = {
            let mut st = self.core.state.lock().expect("yamux state poisoned");
            if let Some(id) = st.accept_queue.pop_front() {
                self.core.send_window_update_locked(&mut st, id);
                return Ok(YamuxStream::new(self.core.clone(), id));
            }
            if st.closed {
                return Err(st.close_err.clone().unwrap_or(YamuxError::SessionShutdown));
            }
            let (tx, rx) = oneshot::channel();
            st.accept_waiters.push_back(tx);
            rx
        };

        let id = rx.await.unwrap_or(Err(YamuxError::SessionShutdown))?;
        {
            let mut st = self.core.state.lock().expect("yamux state poisoned");
            self.core.send_window_update_locked(&mut st, id);
        }
        Ok(YamuxStream::new(self.core.clone(), id))
    }

    /// Sends a yamux `T_PING | SYN` and waits up to `config.write_timeout` for
    /// `T_PING | ACK`, returning the measured round-trip duration.
    pub async fn ping(&self) -> Result<Duration, YamuxError> {
        self.core.ping(self.core.config.write_timeout).await
    }

    /// Sends a yamux `T_PING | SYN` with an explicit timeout.
    pub async fn ping_with_timeout(&self, timeout: Duration) -> Result<Duration, YamuxError> {
        self.core.ping(timeout).await
    }

    /// Sends a `T_GOAWAY` (`NORMAL`) frame advising the peer not to open new streams.
    pub fn go_away(&self) {
        let mut st = self.core.state.lock().expect("yamux state poisoned");
        if !st.closed {
            let hdr = FrameHeader::new(FrameType::GoAway, 0, 0, goaway::NORMAL).encode();
            self.core.enqueue_control_locked(&mut st, hdr);
        }
    }

    /// Returns whether the session is closed.
    pub fn is_closed(&self) -> bool {
        self.core.state.lock().expect("yamux state poisoned").closed
    }

    /// Number of currently active streams tracked by this session.
    pub fn num_streams(&self) -> usize {
        self.core
            .state
            .lock()
            .expect("yamux state poisoned")
            .streams
            .len()
    }

    /// Current LEDBAT unconfirmed byte budget (for diagnostics and tests).
    pub fn ledbat_budget(&self) -> f64 {
        self.core
            .state
            .lock()
            .expect("yamux state poisoned")
            .ledbat
            .budget()
    }

    /// Awaits session closure and returns the close error, if abnormal.
    pub async fn closed(&self) -> Option<YamuxError> {
        let rx = {
            let mut st = self.core.state.lock().expect("yamux state poisoned");
            if st.closed {
                return st.close_err.clone();
            }
            let (tx, rx) = oneshot::channel();
            st.close_waiters.push(tx);
            rx
        };
        rx.await.ok().flatten()
    }

    /// Closes the session and all active streams. Data the streams had accepted is
    /// still written, for at most [`CLOSE_DRAIN_TIMEOUT`].
    pub fn close(&self) {
        self.core.shutdown(None);
    }
}

// ---------------------------------------------------------------------------
// Background I/O Loops (Reader, Writer, KeepAlive)
// ---------------------------------------------------------------------------

async fn reader_loop<R: AsyncRead + Unpin>(mut reader: R, core: Arc<SessionCore>) {
    let mut hdr_buf = [0u8; HEADER_LEN];
    loop {
        if let Err(err) = reader.read_exact(&mut hdr_buf).await {
            if err.kind() == io::ErrorKind::UnexpectedEof {
                core.shutdown(None);
            } else {
                core.shutdown(Some(YamuxError::Io(err.to_string())));
            }
            return;
        }

        let header = match FrameHeader::decode(&hdr_buf) {
            Ok(h) => h,
            Err(proto_err) => {
                send_proto_goaway_and_shutdown(&core, proto_err).await;
                return;
            }
        };

        // Check the stream's effective max window (accounting for grow_window)
        // immediately upon receiving a complete T_DATA header before allocating or
        // reading the body.
        let body = if header.frame_type == FrameType::Data {
            let effective_max = {
                let st = core.state.lock().expect("yamux state poisoned");
                let stream_max = st
                    .streams
                    .get(&header.stream_id)
                    .map(|e| e.max_window)
                    .unwrap_or(0);
                core.config.max_stream_window.max(stream_max)
            };
            if header.length > effective_max {
                send_proto_goaway_and_shutdown(
                    &core,
                    YamuxError::Protocol(
                        "data frame exceeds the maximum stream window".to_string(),
                    ),
                )
                .await;
                return;
            }
            if header.length > 0 {
                let mut buf = vec![0u8; header.length as usize];
                if let Err(err) = reader.read_exact(&mut buf).await {
                    if err.kind() == io::ErrorKind::UnexpectedEof {
                        core.shutdown(None);
                    } else {
                        core.shutdown(Some(YamuxError::Io(err.to_string())));
                    }
                    return;
                }
                Bytes::from(buf)
            } else {
                Bytes::new()
            }
        } else {
            Bytes::new()
        };

        let dispatch_res = handle_incoming_frame(&core, header, body);
        if let Err(proto_err) = dispatch_res {
            send_proto_goaway_and_shutdown(&core, proto_err).await;
            return;
        }
    }
}

async fn send_proto_goaway_and_shutdown(core: &Arc<SessionCore>, err: YamuxError) {
    {
        let mut st = core.state.lock().expect("yamux state poisoned");
        if !st.closed {
            let hdr = FrameHeader::new(FrameType::GoAway, 0, 0, goaway::PROTOCOL_ERROR).encode();
            core.enqueue_control_locked(&mut st, hdr);
        }
    }
    // Give writer_loop one scheduling turn to emit GOAWAY_PROTO before aborting.
    tokio::task::yield_now().await;
    core.shutdown(Some(err));
}

fn handle_incoming_frame(
    core: &Arc<SessionCore>,
    header: FrameHeader,
    body: Bytes,
) -> Result<(), YamuxError> {
    let now = core.now_ms();
    let mut st = core.state.lock().expect("yamux state poisoned");
    if st.closed {
        return Ok(());
    }

    match header.frame_type {
        FrameType::Data | FrameType::WindowUpdate => {
            st.last_frame_recv_ms = now;
            if (header.flags & flags::SYN) != 0 {
                handle_incoming_syn(core, &mut st, header.stream_id)?;
            }
            if !st.streams.contains_key(&header.stream_id) {
                return Ok(());
            }
            // Apply ACK/RST first; if RST fired, stream is reset and payload is dropped.
            if !process_pre_payload_flags(&mut st, header.stream_id, header.flags) {
                return Ok(());
            }
            if header.frame_type == FrameType::WindowUpdate {
                if let Some(entry) = st.streams.get_mut(&header.stream_id) {
                    entry.send_window = entry.send_window.saturating_add(u64::from(header.length));
                    if let Some(w) = entry.write_waker.take() {
                        w.wake();
                    }
                }
            } else if !body.is_empty() {
                let len = body.len();
                let entry = st.streams.get_mut(&header.stream_id).expect("checked");
                if !entry.is_recv_open() {
                    return Err(YamuxError::Protocol(format!(
                        "data received after remote FIN (stream {})",
                        header.stream_id
                    )));
                }
                if len > entry.recv_window as usize {
                    return Err(YamuxError::Protocol(format!(
                        "receive window exceeded (stream {})",
                        header.stream_id
                    )));
                }
                entry.recv_window -= len as u32;
                entry.queued_bytes += len;
                entry.recv_queue.push_back(body);
                if let Some(w) = entry.read_waker.take() {
                    w.wake();
                }
            }
            // Process FIN *after* enqueuing any T_DATA body so a LocalClose +
            // T_DATA|FIN frame moves its final bytes into detached.recv_queue.
            if (header.flags & flags::FIN) != 0 {
                process_fin_flag(&mut st, header.stream_id)?;
            }
        }
        FrameType::Ping => {
            st.last_frame_recv_ms = now;
            if (header.flags & flags::SYN) != 0 {
                let ack = FrameHeader::new(FrameType::Ping, flags::ACK, 0, header.length).encode();
                core.enqueue_control_locked(&mut st, ack);
            } else if let Some(kind) = st.pings.remove(&header.length) {
                match kind {
                    PingKind::User { tx, start_ms } => {
                        let rtt_ms = (now - start_ms).max(0.0);
                        let _ = tx.send(Ok(Duration::from_secs_f64(rtt_ms / 1000.0)));
                    }
                    PingKind::Probe { at, start_ms } => {
                        let rtt_ms = (now - start_ms).max(0.0);
                        let mut decs: Vec<(u32, u64)> = Vec::new();
                        st.ledbat.on_probe_ack(at, rtt_ms, now, |sid, bytes| {
                            decs.push((sid, bytes));
                        });
                        for (sid, bytes) in decs {
                            if let Some(entry) = st.streams.get_mut(&sid) {
                                entry.unconfirmed = entry.unconfirmed.saturating_sub(bytes);
                            }
                        }
                        core.pump_locked(&mut st);
                    }
                }
            }
        }
        FrameType::GoAway => {
            if header.length == goaway::NORMAL {
                st.remote_go_away = true;
            } else if header.length == goaway::PROTOCOL_ERROR {
                return Err(YamuxError::Protocol("remote protocol error".to_string()));
            } else {
                return Err(YamuxError::Protocol(format!(
                    "remote yamux error {}",
                    header.length
                )));
            }
        }
    }

    Ok(())
}

fn handle_incoming_syn(
    core: &Arc<SessionCore>,
    st: &mut SessionState,
    id: u32,
) -> Result<(), YamuxError> {
    // Reject stream ID 0 (reserved for session frames) and wrong peer parity
    // (client opens odd IDs, server opens even IDs).
    let expected_peer_parity = match core.role {
        Role::Client => 0,
        Role::Server => 1,
    };
    if id == 0 || (id & 1) != expected_peer_parity {
        return Err(YamuxError::Protocol(format!(
            "invalid incoming stream id ({id})"
        )));
    }
    if st.streams.contains_key(&id) {
        return Err(YamuxError::Protocol(format!(
            "duplicate stream declared ({id})"
        )));
    }
    let entry = StreamEntry::new(StreamPhase::SynReceived);
    st.streams.insert(id, entry);

    while let Some(waiter) = st.accept_waiters.pop_front() {
        if waiter.send(Ok(id)).is_ok() {
            return Ok(());
        }
    }

    if st.accept_queue.len() >= core.config.accept_backlog {
        st.streams.remove(&id);
        let rst = FrameHeader::new(FrameType::WindowUpdate, flags::RST, id, 0).encode();
        core.enqueue_control_locked(st, rst);
        return Ok(());
    }

    st.accept_queue.push_back(id);
    Ok(())
}

/// Processes `ACK` and `RST` before frame payload handling. Returns `false` if
/// the stream was reset and removed (so caller skips payload & FIN).
fn process_pre_payload_flags(st: &mut SessionState, id: u32, f: u16) -> bool {
    if (f & flags::ACK) != 0 {
        if let Some(entry) = st.streams.get_mut(&id) {
            if entry.phase == StreamPhase::SynSent {
                entry.phase = StreamPhase::Established;
            }
            entry.clear_open_timer();
        }
        SessionCore::establish_locked(st, id);
    }

    if (f & flags::RST) != 0 {
        // Discard from accept queue if peer reset before accept() popped it.
        if let Some(pos) = st.accept_queue.iter().position(|&sid| sid == id) {
            st.accept_queue.remove(pos);
            if let Some(entry) = st.streams.get_mut(&id) {
                // Never handed to application -> no detached state needed.
                entry.read_half_alive = false;
                entry.write_half_alive = false;
            }
        }
        if let Some(entry) = st.streams.get_mut(&id) {
            entry.phase = StreamPhase::Reset;
        }
        SessionCore::forget_locked(st, id, true);
        return false;
    }

    true
}

fn process_fin_flag(st: &mut SessionState, id: u32) -> Result<(), YamuxError> {
    let mut forget = false;
    if let Some(entry) = st.streams.get_mut(&id) {
        match entry.phase {
            StreamPhase::SynSent | StreamPhase::SynReceived | StreamPhase::Established => {
                entry.phase = StreamPhase::RemoteClose;
            }
            StreamPhase::LocalClose => {
                entry.phase = StreamPhase::Closed;
                forget = true;
            }
            other => {
                return Err(YamuxError::Protocol(format!(
                    "unexpected FIN in state {other:?}"
                )));
            }
        }
        entry.wake_all();
    }
    if forget {
        SessionCore::forget_locked(st, id, false);
    }
    Ok(())
}

async fn write_all_with_progress_timeout<W: AsyncWrite + Unpin>(
    writer: &mut W,
    mut slice: &[u8],
    timeout: Duration,
) -> Result<(), YamuxError> {
    while !slice.is_empty() {
        let write_fut = writer.write(slice);
        let n = if timeout.is_zero() {
            write_fut.await.map_err(|e| YamuxError::Io(e.to_string()))?
        } else {
            tokio::time::timeout(timeout, write_fut)
                .await
                .map_err(|_| YamuxError::WriteTimeout)?
                .map_err(|e| YamuxError::Io(e.to_string()))?
        };
        if n == 0 {
            return Err(YamuxError::Io(
                "underlying yamux transport accepted 0 bytes".to_string(),
            ));
        }
        slice = &slice[n..];
    }
    Ok(())
}

async fn flush_with_timeout<W: AsyncWrite + Unpin>(
    writer: &mut W,
    timeout: Duration,
) -> Result<(), YamuxError> {
    let flush_fut = writer.flush();
    if timeout.is_zero() {
        flush_fut.await.map_err(|e| YamuxError::Io(e.to_string()))
    } else {
        tokio::time::timeout(timeout, flush_fut)
            .await
            .map_err(|_| YamuxError::WriteTimeout)?
            .map_err(|e| YamuxError::Io(e.to_string()))
    }
}

async fn writer_loop<W: AsyncWrite + Unpin>(writer: W, core: Arc<SessionCore>) {
    let session = YamuxSession { core: core.clone() };
    tokio::select! {
        () = write_frames(writer, core) => {}
        () = async {
            session.closed().await;
            tokio::time::sleep(CLOSE_DRAIN_TIMEOUT).await;
        } => {}
    }
}

async fn write_frames<W: AsyncWrite + Unpin>(mut writer: W, core: Arc<SessionCore>) {
    let timeout = core.config.write_timeout;
    let mut scratch = Vec::with_capacity(HEADER_LEN + crate::ledbat::MAX_FRAME);

    loop {
        let notified = core.writer_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let next = {
            let mut st = core.state.lock().expect("yamux state poisoned");
            if let Some(item) = st.wire_queue.pop_front() {
                Some(item)
            } else if st.closed {
                return;
            } else {
                None
            }
        };

        let Some(item) = next else {
            notified.await;
            continue;
        };

        match item {
            OutboundItem::Control(hdr) => {
                if let Err(err) = write_all_with_progress_timeout(&mut writer, &hdr, timeout).await
                {
                    core.shutdown(Some(err));
                    return;
                }
            }
            OutboundItem::Data {
                stream_id,
                header,
                body,
            } => {
                scratch.clear();
                scratch.extend_from_slice(&header);
                scratch.extend_from_slice(&body);
                if let Err(err) =
                    write_all_with_progress_timeout(&mut writer, &scratch, timeout).await
                {
                    core.shutdown(Some(err));
                    return;
                }
                let mut st = core.state.lock().expect("yamux state poisoned");
                if let Some(entry) = st.streams.get_mut(&stream_id) {
                    entry.write_pending = false;
                    let emit_fin = entry.pending_fin;
                    if let Some(w) = entry.write_waker.take() {
                        w.wake();
                    }
                    if emit_fin {
                        core.emit_fin_locked(&mut st, stream_id);
                    }
                }
            }
        }

        // Flush when the outbound queue drains so small control/data frames are sent promptly.
        let queue_empty = core
            .state
            .lock()
            .expect("yamux state poisoned")
            .wire_queue
            .is_empty();
        if queue_empty {
            if let Err(err) = flush_with_timeout(&mut writer, timeout).await {
                core.shutdown(Some(err));
                return;
            }
        }
    }
}

async fn keepalive_loop(core: Arc<SessionCore>) {
    let keep_alive = core.config.keep_alive;
    let keep_alive_ms = keep_alive.as_secs_f64() * 1000.0;
    let write_timeout = core.config.write_timeout;
    let write_timeout_ms = write_timeout.as_secs_f64() * 1000.0;

    let mut delay = keep_alive;
    loop {
        tokio::time::sleep(delay).await;
        let (closed, idle_ms) = {
            let st = core.state.lock().expect("yamux state poisoned");
            (st.closed, core.now_ms() - st.last_frame_recv_ms)
        };
        if closed {
            return;
        }
        if idle_ms < keep_alive_ms {
            let rem_ms = (keep_alive_ms - idle_ms).max(1.0);
            delay = Duration::from_secs_f64(rem_ms / 1000.0);
            continue;
        }

        let probe_sent_ms = core.now_ms();
        match core.ping(write_timeout).await {
            Ok(_) => {
                delay = keep_alive;
            }
            Err(_) => {
                let (closed, last_recv_ms) = {
                    let st = core.state.lock().expect("yamux state poisoned");
                    (st.closed, st.last_frame_recv_ms)
                };
                if closed {
                    return;
                }
                let recent_idle_ms = core.now_ms() - last_recv_ms;
                // Count incoming frames as evidence of liveness even if the ping reply
                // is delayed behind an upload on the shared TCP/SSH connection.
                if last_recv_ms > probe_sent_ms || recent_idle_ms < write_timeout_ms {
                    let clamped_idle = recent_idle_ms.clamp(0.0, keep_alive_ms);
                    let rem_ms = (keep_alive_ms - clamped_idle).max(1.0);
                    delay = Duration::from_secs_f64(rem_ms / 1000.0);
                    continue;
                }
                core.shutdown(Some(YamuxError::KeepAliveTimeout));
                return;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Stream Handle & Split Halves (AsyncRead + AsyncWrite)
// ---------------------------------------------------------------------------

fn poll_stream_read(
    core: &Arc<SessionCore>,
    id: u32,
    cx: &mut Context<'_>,
    buf: &mut ReadBuf<'_>,
) -> Poll<io::Result<()>> {
    let mut st = core.state.lock().expect("yamux state poisoned");
    if let Some(entry) = st.streams.get_mut(&id) {
        if !entry.recv_queue.is_empty() {
            let mut copied = 0usize;
            while buf.remaining() > 0 {
                let Some(front) = entry.recv_queue.front_mut() else {
                    break;
                };
                let take = front.len().min(buf.remaining());
                buf.put_slice(&front[..take]);
                copied += take;
                if take == front.len() {
                    entry.recv_queue.pop_front();
                } else {
                    let _ = front.split_to(take);
                }
            }
            entry.queued_bytes = entry.queued_bytes.saturating_sub(copied);
            if entry.is_recv_open() {
                core.send_window_update_locked(&mut st, id);
            }
            return Poll::Ready(Ok(()));
        }

        return match entry.phase {
            StreamPhase::Reset => Poll::Ready(Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "stream reset",
            ))),
            StreamPhase::RemoteClose | StreamPhase::Closed => Poll::Ready(Ok(())),
            _ => {
                entry.read_waker = Some(cx.waker().clone());
                Poll::Pending
            }
        };
    }

    if let Some(det) = st.detached.get_mut(&id) {
        if !det.recv_queue.is_empty() {
            while buf.remaining() > 0 {
                let Some(front) = det.recv_queue.front_mut() else {
                    break;
                };
                let take = front.len().min(buf.remaining());
                buf.put_slice(&front[..take]);
                if take == front.len() {
                    det.recv_queue.pop_front();
                } else {
                    let _ = front.split_to(take);
                }
            }
            return Poll::Ready(Ok(()));
        }
        return if det.reset {
            Poll::Ready(Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "stream reset",
            )))
        } else {
            Poll::Ready(Ok(()))
        };
    }

    Poll::Ready(Ok(()))
}

fn poll_stream_write(
    core: &Arc<SessionCore>,
    id: u32,
    cx: &mut Context<'_>,
    buf: &[u8],
) -> Poll<io::Result<usize>> {
    let mut st = core.state.lock().expect("yamux state poisoned");
    if st.closed {
        return Poll::Ready(Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "session shutdown",
        )));
    }
    let frame_cap = st.ledbat.frame_size();
    let Some(entry) = st.streams.get_mut(&id) else {
        if let Some(det) = st.detached.get(&id) {
            if det.reset {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::ConnectionReset,
                    "stream reset",
                )));
            }
        }
        return Poll::Ready(Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "stream closed",
        )));
    };

    match entry.phase {
        StreamPhase::Reset => {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::ConnectionReset,
                "stream reset",
            )));
        }
        StreamPhase::LocalClose | StreamPhase::Closed => {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "stream closed",
            )));
        }
        _ => {}
    }

    if entry.pending_fin {
        return Poll::Ready(Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "stream closed",
        )));
    }

    if buf.is_empty() {
        return Poll::Ready(Ok(0));
    }

    if entry.write_pending || entry.send_window == 0 {
        entry.write_waker = Some(cx.waker().clone());
        return Poll::Pending;
    }

    let n = buf
        .len()
        .min(entry.send_window.min(usize::MAX as u64) as usize)
        .min(frame_cap);
    let send_flags = entry.send_flags();
    entry.send_window -= n as u64;
    entry.write_pending = true;

    let hdr = FrameHeader::new(FrameType::Data, send_flags, id, n as u32).encode();
    let body = Bytes::copy_from_slice(&buf[..n]);
    st.waiting_data.push_back(WaitingDataFrame {
        stream_id: id,
        header: hdr,
        body,
    });
    core.pump_locked(&mut st);

    Poll::Ready(Ok(n))
}

fn poll_stream_flush(
    core: &Arc<SessionCore>,
    id: u32,
    cx: &mut Context<'_>,
) -> Poll<io::Result<()>> {
    let mut st = core.state.lock().expect("yamux state poisoned");
    if st.closed {
        return Poll::Ready(Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "session shutdown",
        )));
    }
    let Some(entry) = st.streams.get_mut(&id) else {
        if let Some(det) = st.detached.get(&id) {
            if det.reset {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::ConnectionReset,
                    "stream reset",
                )));
            }
        }
        return Poll::Ready(Ok(()));
    };
    if entry.phase == StreamPhase::Reset {
        return Poll::Ready(Err(io::Error::new(
            io::ErrorKind::ConnectionReset,
            "stream reset",
        )));
    }
    if entry.write_pending {
        entry.write_waker = Some(cx.waker().clone());
        return Poll::Pending;
    }
    Poll::Ready(Ok(()))
}

fn poll_stream_shutdown(
    core: &Arc<SessionCore>,
    id: u32,
    cx: &mut Context<'_>,
) -> Poll<io::Result<()>> {
    let mut st = core.state.lock().expect("yamux state poisoned");
    if st.closed {
        return Poll::Ready(Ok(()));
    }
    let Some(entry) = st.streams.get_mut(&id) else {
        return Poll::Ready(Ok(()));
    };
    if entry.phase == StreamPhase::Reset {
        return Poll::Ready(Err(io::Error::new(
            io::ErrorKind::ConnectionReset,
            "stream reset",
        )));
    }
    if entry.write_pending {
        entry.write_waker = Some(cx.waker().clone());
        return Poll::Pending;
    }
    core.emit_fin_locked(&mut st, id);
    Poll::Ready(Ok(()))
}

fn grow_stream_window(core: &Arc<SessionCore>, id: u32, bytes: u32) {
    let mut st = core.state.lock().expect("yamux state poisoned");
    let Some(entry) = st.streams.get_mut(&id) else {
        return;
    };
    entry.max_window = entry.max_window.max(bytes);
    if matches!(
        entry.phase,
        StreamPhase::SynSent
            | StreamPhase::SynReceived
            | StreamPhase::Established
            | StreamPhase::LocalClose
    ) {
        core.send_window_update_locked(&mut st, id);
    }
}

fn close_stream_write(core: &Arc<SessionCore>, id: u32) {
    let mut st = core.state.lock().expect("yamux state poisoned");
    if st.closed {
        return;
    }
    let Some(entry) = st.streams.get_mut(&id) else {
        return;
    };
    if entry.write_pending {
        entry.pending_fin = true;
    } else {
        core.emit_fin_locked(&mut st, id);
    }
}

fn reset_stream(core: &Arc<SessionCore>, id: u32) {
    let mut st = core.state.lock().expect("yamux state poisoned");
    if st.closed {
        return;
    }
    let should_rst = if let Some(entry) = st.streams.get_mut(&id) {
        if !matches!(entry.phase, StreamPhase::Closed | StreamPhase::Reset) {
            entry.phase = StreamPhase::Reset;
            true
        } else {
            false
        }
    } else {
        false
    };
    if should_rst {
        let rst = FrameHeader::new(FrameType::WindowUpdate, flags::RST, id, 0).encode();
        core.enqueue_control_locked(&mut st, rst);
        SessionCore::forget_locked(&mut st, id, true);
    }
}

fn drop_stream_half(core: &Arc<SessionCore>, id: u32, is_read: bool) {
    let mut st = core.state.lock().expect("yamux state poisoned");
    let closed = st.closed;
    if let Some(entry) = st.streams.get_mut(&id) {
        if is_read {
            entry.read_half_alive = false;
        } else {
            entry.write_half_alive = false;
        }
        if !entry.read_half_alive && !entry.write_half_alive {
            let phase = entry.phase;
            let local_closing = phase == StreamPhase::LocalClose || entry.pending_fin;
            let should_rst = !closed
                && !local_closing
                && !matches!(phase, StreamPhase::Closed | StreamPhase::Reset);
            if should_rst {
                entry.phase = StreamPhase::Reset;
                let rst = FrameHeader::new(FrameType::WindowUpdate, flags::RST, id, 0).encode();
                core.enqueue_control_locked(&mut st, rst);
                SessionCore::forget_locked(&mut st, id, true);
            } else if !local_closing {
                // Keep in streams until pending_fin flushes / peer FIN arrives, else forget.
                SessionCore::forget_locked(&mut st, id, phase == StreamPhase::Reset);
            }
        }
    } else if let Some(det) = st.detached.get_mut(&id) {
        if is_read {
            det.read_half_alive = false;
        } else {
            det.write_half_alive = false;
        }
        if !det.read_half_alive && !det.write_half_alive {
            st.detached.remove(&id);
        }
    }
}

/// Receive half of a split [`YamuxStream`].
pub struct YamuxRecvStream {
    core: Arc<SessionCore>,
    id: u32,
}

impl YamuxRecvStream {
    pub fn id(&self) -> u32 {
        self.id
    }

    /// Grows this stream's receive window to at least `bytes` (for bulk
    /// transfers on high bandwidth-delay product links).
    pub fn grow_window(&self, bytes: u32) {
        grow_stream_window(&self.core, self.id, bytes);
    }

    /// Aborts the stream with a `RST` frame.
    pub fn reset(&self) {
        reset_stream(&self.core, self.id);
    }
}

impl AsyncRead for YamuxRecvStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        poll_stream_read(&self.core, self.id, cx, buf)
    }
}

impl Drop for YamuxRecvStream {
    fn drop(&mut self) {
        drop_stream_half(&self.core, self.id, true);
    }
}

/// Send half of a split [`YamuxStream`].
pub struct YamuxSendStream {
    core: Arc<SessionCore>,
    id: u32,
}

impl YamuxSendStream {
    pub fn id(&self) -> u32 {
        self.id
    }

    /// Half-closes the write side (`FIN`), keeping the read half open.
    pub fn close_write(&self) {
        close_stream_write(&self.core, self.id);
    }

    /// Aborts the stream with a `RST` frame.
    pub fn reset(&self) {
        reset_stream(&self.core, self.id);
    }
}

impl AsyncWrite for YamuxSendStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        poll_stream_write(&self.core, self.id, cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        poll_stream_flush(&self.core, self.id, cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        poll_stream_shutdown(&self.core, self.id, cx)
    }
}

impl Drop for YamuxSendStream {
    fn drop(&mut self) {
        drop_stream_half(&self.core, self.id, false);
    }
}

/// Cloneable lock-free control handle for a [`YamuxStream`] allowing
/// `grow_window`, `close_write`, and `reset` concurrently with active reads/writes.
#[derive(Clone)]
pub struct YamuxStreamControl {
    core: Arc<SessionCore>,
    id: u32,
}

impl YamuxStreamControl {
    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn grow_window(&self, bytes: u32) {
        grow_stream_window(&self.core, self.id, bytes);
    }

    pub fn close_write(&self) {
        close_stream_write(&self.core, self.id);
    }

    pub fn reset(&self) {
        reset_stream(&self.core, self.id);
    }
}

/// A multiplexed bidirectional yamux stream implementing [`AsyncRead`] + [`AsyncWrite`].
pub struct YamuxStream {
    recv: YamuxRecvStream,
    send: YamuxSendStream,
}

impl YamuxStream {
    fn new(core: Arc<SessionCore>, id: u32) -> Self {
        Self {
            recv: YamuxRecvStream {
                core: core.clone(),
                id,
            },
            send: YamuxSendStream { core, id },
        }
    }

    pub fn id(&self) -> u32 {
        self.recv.id
    }

    /// Returns a cloneable control handle for concurrent `grow_window` / `close_write` / `reset`.
    pub fn control(&self) -> YamuxStreamControl {
        YamuxStreamControl {
            core: self.recv.core.clone(),
            id: self.recv.id,
        }
    }

    /// Splits the stream into independent receive and send halves.
    pub fn into_split(self) -> (YamuxRecvStream, YamuxSendStream) {
        (self.recv, self.send)
    }

    /// Lets the peer send up to `bytes` unread on this stream (never below
    /// `config.max_stream_window`), sending an immediate window update on
    /// established streams.
    pub fn grow_window(&self, bytes: u32) {
        self.recv.grow_window(bytes);
    }

    /// Half-closes the write side (`FIN`), leaving the read side open until the
    /// peer sends its own `FIN`.
    pub fn close_write(&self) {
        self.send.close_write();
    }

    /// Aborts both directions immediately by sending a yamux `RST` frame.
    pub fn reset(&self) {
        self.send.reset();
    }
}

impl AsyncRead for YamuxStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.recv).poll_read(cx, buf)
    }
}

impl AsyncWrite for YamuxStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.send).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.send).poll_shutdown(cx)
    }
}
