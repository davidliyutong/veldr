//! Async stream handles (`MuxStream`) and `tokio::io::{AsyncRead, AsyncWrite}`
//! raw-byte adapter (`MuxStreamIo`) for hublink L1 streams.

use std::collections::VecDeque;
use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use bytes::{Buf, Bytes};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{oneshot, Notify};

use crate::error::{FrameCodecError, HublinkError};
use crate::frame::{CancelCode, StreamKind, StreamLanes};
use crate::mux::{MuxInner, OutboundItem, OutboundKind};
use crate::transport::LaneClass;

/// Maximum payload length for reverse bridge control frames permitted to bypass
/// receive-side stream pause (`streamport.ts` parity).
pub const MAX_BYPASS_CONTROL_BYTES: usize = 256;

/// Bridge wire `aux` value tagging JSON control messages.
pub const AUX_JSON: u32 = 0;
pub const AUX_CHUNK: u32 = 3;
pub const BRIDGE_WINDOW: usize = 8;
pub const BRIDGE_BULK_WINDOW: usize = 64;

/// Predicate deciding whether a single-frame message may bypass a paused stream.
pub type BypassPredicate = Arc<dyn Fn(&[u8], u32) -> bool + Send + Sync>;

/// Transport flow control on AUX_JSON, separate from opaque application
/// text (AUX_TEXT), binary channel messages and HTTP body chunks.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(tag = "t", rename_all = "camelCase", deny_unknown_fields)]
pub enum BridgeControl {
    Credit { n: usize },
    Abort,
    End,
}

impl BridgeControl {
    pub fn decode(payload: &[u8], aux: u32) -> Option<Self> {
        if aux != AUX_JSON || payload.len() > MAX_BYPASS_CONTROL_BYTES {
            return None;
        }
        serde_json::from_slice(payload).ok()
    }

    pub fn encode(&self) -> Bytes {
        serde_json::to_vec(self).unwrap().into()
    }
}

/// End must remain ordered after the last body chunk.
pub fn is_bypass_bridge_control(payload: &[u8], aux: u32) -> bool {
    matches!(
        BridgeControl::decode(payload, aux),
        Some(BridgeControl::Credit { .. } | BridgeControl::Abort)
    )
}

/// Convenience helper returning `is_bypass_bridge_control` as a `BypassPredicate`.
pub fn bridge_control_bypass() -> BypassPredicate {
    Arc::new(is_bypass_bridge_control)
}

/// Options for opening a new outbound L1 stream.
#[derive(Debug, Clone)]
pub struct OpenStreamOptions {
    pub kind: StreamKind,
    pub lanes: Option<StreamLanes>,
    pub payload: Bytes,
    pub fin: bool,
}

impl Default for OpenStreamOptions {
    fn default() -> Self {
        Self {
            kind: StreamKind::Request,
            lanes: None,
            payload: Bytes::new(),
            fin: false,
        }
    }
}

/// Per-message options when sending on an open L1 stream.
#[derive(Debug, Clone, Copy, Default)]
pub struct StreamSendOptions {
    pub fin: bool,
    pub aux: u32,
}

/// Single reassembled inbound L1 message delivered on a stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InboundMessage {
    pub data: Bytes,
    pub aux: u32,
}

/// Event yielded by `MuxStream::recv`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamEvent {
    Message(InboundMessage),
    /// Remote peer ended its send direction cleanly (FIN) and all queued
    /// messages have been delivered. The local direction may still be open, so
    /// `Cancelled` can follow.
    End,
    /// Stream was cancelled locally, remotely, by overflow, or by session close.
    Cancelled {
        code: CancelCode,
        reason: String,
    },
}

/// What the handle's holder has been told about the stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecvPhase {
    Receiving,
    /// `End` was delivered while the local direction may still be open.
    Ended,
    Cancelled,
}

/// Lifecycle handle for a single bidirectional hublink L1 stream.
pub struct MuxStream {
    id: u32,
    kind: StreamKind,
    send_lane: LaneClass,
    recv_lane: LaneClass,
    open_payload: Bytes,
    inner: Arc<Mutex<MuxInner>>,
    wake_driver: Arc<Notify>,
    recv_notify: Arc<Notify>,
    write_notify: Arc<Notify>,
    phase: RecvPhase,
}

impl std::fmt::Debug for MuxStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MuxStream")
            .field("id", &self.id)
            .field("kind", &self.kind)
            .field("send_lane", &self.send_lane)
            .field("recv_lane", &self.recv_lane)
            .finish()
    }
}

impl MuxStream {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        id: u32,
        kind: StreamKind,
        send_lane: LaneClass,
        recv_lane: LaneClass,
        open_payload: Bytes,
        inner: Arc<Mutex<MuxInner>>,
        wake_driver: Arc<Notify>,
        recv_notify: Arc<Notify>,
        write_notify: Arc<Notify>,
    ) -> Self {
        Self {
            id,
            kind,
            send_lane,
            recv_lane,
            open_payload,
            inner,
            wake_driver,
            recv_notify,
            write_notify,
            phase: RecvPhase::Receiving,
        }
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn kind(&self) -> StreamKind {
        self.kind
    }

    pub fn send_lane(&self) -> LaneClass {
        self.send_lane
    }

    pub fn recv_lane(&self) -> LaneClass {
        self.recv_lane
    }

    pub fn open_payload(&self) -> &Bytes {
        &self.open_payload
    }

    pub fn is_closed(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.is_stream_closed(self.id)
    }

    /// Whether the stream is over in both directions and its last event was
    /// delivered.
    pub fn is_finished(&self) -> bool {
        match self.phase {
            RecvPhase::Receiving => false,
            RecvPhase::Ended => {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.is_stream_finished(self.id)
            }
            RecvPhase::Cancelled => true,
        }
    }

    pub fn recv_buffered_bytes(&self) -> usize {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.stream_recv_buffered_bytes(self.id)
    }

    /// Enqueues a message (fragmenting if needed) and resolves once all its
    /// frames have been written to the underlying lane.
    pub async fn send(&self, data: Bytes, opts: StreamSendOptions) -> Result<(), HublinkError> {
        let rx = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let max_msg = guard.max_message_bytes;
            if data.len() > max_msg {
                return Err(HublinkError::Frame(FrameCodecError::MessageTooLarge {
                    len: data.len(),
                    limit: max_msg,
                }));
            }
            let (tx, rx) = oneshot::channel();
            guard.enqueue_stream_item(
                self.id,
                OutboundItem {
                    kind: OutboundKind::Data,
                    data,
                    aux: opts.aux,
                    fin: opts.fin,
                    offset: 0,
                    done: Some(tx),
                },
            )?;
            rx
        };
        self.wake_driver.notify_one();
        match rx.await {
            Ok(res) => res,
            Err(_) => Err(HublinkError::StreamClosed),
        }
    }

    /// Synchronously enqueues a message into the stream's outbound queue.
    /// Returns `false` if closed, already ended, or exceeding `max_message_bytes`.
    pub fn try_send(&self, data: Bytes, opts: StreamSendOptions) -> bool {
        let ok = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if data.len() > guard.max_message_bytes {
                return false;
            }
            guard
                .enqueue_stream_item(
                    self.id,
                    OutboundItem {
                        kind: OutboundKind::Data,
                        data,
                        aux: opts.aux,
                        fin: opts.fin,
                        offset: 0,
                        done: None,
                    },
                )
                .is_ok()
        };
        if ok {
            self.wake_driver.notify_one();
        }
        ok
    }

    /// Half-closes the local send direction cleanly (enqueues empty DATA+FIN).
    pub fn end(&self) {
        let ok = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .enqueue_stream_item(
                    self.id,
                    OutboundItem {
                        kind: OutboundKind::Data,
                        data: Bytes::new(),
                        aux: 0,
                        fin: true,
                        offset: 0,
                        done: None,
                    },
                )
                .is_ok()
        };
        if ok {
            self.wake_driver.notify_one();
        }
    }

    /// Cancels the stream in both directions (sends CANCEL on the control lane).
    pub fn cancel(&self, code: CancelCode, reason: &str) {
        let wake = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.cancel_stream_by_id(self.id, code, reason, true)
        };
        if wake {
            self.wake_driver.notify_one();
        }
    }

    /// Pauses inbound message delivery; messages buffer up to `max_stream_recv_bytes`
    /// and flow credit pauses. An optional `bypass` predicate lets tiny single-frame
    /// control messages (e.g. `<= 256B` reverse bridge credit/abort) deliver immediately.
    pub fn pause(&self, bypass: Option<BypassPredicate>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.pause_stream(self.id, bypass);
    }

    /// Resumes inbound message delivery and unblocks buffered messages + credit.
    pub fn resume(&self) {
        let wake = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.resume_stream(self.id)
        };
        if wake {
            self.wake_driver.notify_one();
        }
    }

    /// Receives the next event on this stream (`Message`, `End`, or `Cancelled`).
    /// Returns `None` once the stream is over in both directions, or cancelled,
    /// and its last event has been yielded.
    pub async fn recv(&mut self) -> Option<StreamEvent> {
        while self.wait_readable().await {
            if let Some(event) = self.try_recv() {
                return Some(event);
            }
        }
        None
    }

    /// Waits until `try_recv` has an event to yield; `false` once none will come.
    pub async fn wait_readable(&mut self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .attach_reader(self.id);
        loop {
            let notified = self.recv_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            if self.is_finished() {
                return false;
            }
            {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if guard.stream_has_recv_event(self.id) {
                    return true;
                }
            }
            notified.await;
        }
    }

    /// Non-blocking poll for the next stream event.
    pub fn try_recv(&mut self) -> Option<StreamEvent> {
        let (event, wake_driver) = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.poll_stream_recv(self.id)
        };
        if wake_driver {
            self.wake_driver.notify_one();
        }
        self.note(event)
    }

    /// Waits ONLY for cancellation or a pure remote FIN with zero buffered
    /// messages, leaving all queued messages and flow credit untouched. Like
    /// `recv`, yields a cancellation that follows the FIN.
    pub async fn wait_terminal_while_unattached(&mut self) -> Option<StreamEvent> {
        let recv_notify = self.recv_notify.clone();
        loop {
            let notified = recv_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            let event = {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.poll_stream_terminal_unattached(self.id)
            };
            if event.is_some() {
                return self.note(event);
            }
            if self.is_finished() {
                return None;
            }
            notified.await;
        }
    }

    /// Non-blocking poll for cancellation or pure remote FIN with zero buffered messages.
    pub fn try_recv_terminal_unattached(&mut self) -> Option<StreamEvent> {
        let event = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.poll_stream_terminal_unattached(self.id)
        };
        self.note(event)
    }

    fn note(&mut self, event: Option<StreamEvent>) -> Option<StreamEvent> {
        self.phase = match &event {
            Some(StreamEvent::End) => RecvPhase::Ended,
            Some(StreamEvent::Cancelled { .. }) => RecvPhase::Cancelled,
            Some(StreamEvent::Message(_)) | None => self.phase,
        };
        event
    }

    /// Converts this stream into an `AsyncRead + AsyncWrite` raw-byte adapter
    /// suitable for direct splicing (e.g. port forwards or bulk raw transfers).
    pub fn into_io(self) -> MuxStreamIo {
        MuxStreamIo::new(self)
    }

    /// Returns a cloneable control handle that performs sends, half-close,
    /// cancel, pause/resume, and state queries concurrently with `recv()`.
    pub fn control_handle(&self) -> MuxStreamHandle {
        MuxStreamHandle {
            id: self.id,
            inner: self.inner.clone(),
            wake_driver: self.wake_driver.clone(),
        }
    }

    pub(crate) fn write_notify(&self) -> Arc<Notify> {
        self.write_notify.clone()
    }

    pub(crate) fn inner(&self) -> &Arc<Mutex<MuxInner>> {
        &self.inner
    }

    pub(crate) fn wake_driver(&self) -> &Arc<Notify> {
        &self.wake_driver
    }
}

impl Drop for MuxStream {
    fn drop(&mut self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.drop_stream_handle(self.id);
    }
}

/// Cloneable control/send handle for a [`MuxStream`], allowing concurrent
/// `send`, `try_send`, `end`, `cancel`, `pause`, `resume`, and state inspection
/// while the owning `MuxStream` is parked inside `recv()`.
#[derive(Clone)]
pub struct MuxStreamHandle {
    id: u32,
    inner: Arc<Mutex<MuxInner>>,
    wake_driver: Arc<Notify>,
}

impl MuxStreamHandle {
    /// Declares that the application reads this stream, before its first `recv`.
    pub fn attach(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.attach_reader(self.id);
    }

    pub fn id(&self) -> u32 {
        self.id
    }

    pub fn is_closed(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.is_stream_closed(self.id)
    }

    pub fn recv_buffered_bytes(&self) -> usize {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.stream_recv_buffered_bytes(self.id)
    }

    pub async fn send(&self, data: Bytes, opts: StreamSendOptions) -> Result<(), HublinkError> {
        let rx = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            let max_msg = guard.max_message_bytes;
            if data.len() > max_msg {
                return Err(HublinkError::Frame(FrameCodecError::MessageTooLarge {
                    len: data.len(),
                    limit: max_msg,
                }));
            }
            let (tx, rx) = oneshot::channel();
            guard.enqueue_stream_item(
                self.id,
                OutboundItem {
                    kind: OutboundKind::Data,
                    data,
                    aux: opts.aux,
                    fin: opts.fin,
                    offset: 0,
                    done: Some(tx),
                },
            )?;
            rx
        };
        self.wake_driver.notify_one();
        match rx.await {
            Ok(res) => res,
            Err(_) => Err(HublinkError::StreamClosed),
        }
    }

    pub fn try_send(&self, data: Bytes, opts: StreamSendOptions) -> bool {
        let ok = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if data.len() > guard.max_message_bytes {
                return false;
            }
            guard
                .enqueue_stream_item(
                    self.id,
                    OutboundItem {
                        kind: OutboundKind::Data,
                        data,
                        aux: opts.aux,
                        fin: opts.fin,
                        offset: 0,
                        done: None,
                    },
                )
                .is_ok()
        };
        if ok {
            self.wake_driver.notify_one();
        }
        ok
    }

    pub fn end(&self) {
        let ok = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .enqueue_stream_item(
                    self.id,
                    OutboundItem {
                        kind: OutboundKind::Data,
                        data: Bytes::new(),
                        aux: 0,
                        fin: true,
                        offset: 0,
                        done: None,
                    },
                )
                .is_ok()
        };
        if ok {
            self.wake_driver.notify_one();
        }
    }

    pub fn cancel(&self, code: CancelCode, reason: &str) {
        let wake = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.cancel_stream_by_id(self.id, code, reason, true)
        };
        if wake {
            self.wake_driver.notify_one();
        }
    }

    pub fn pause(&self, bypass: Option<BypassPredicate>) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.pause_stream(self.id, bypass);
    }

    pub fn resume(&self) {
        let wake = {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.resume_stream(self.id)
        };
        if wake {
            self.wake_driver.notify_one();
        }
    }
}

/// Raw byte-stream adapter (`tokio::io::AsyncRead + AsyncWrite`) over a `MuxStream`.
///
/// Each `write` sends a DATA frame chunk (up to `max_payload` bytes) with
/// outbound queue backpressure; `poll_shutdown` sends a clean L1 FIN; reads
/// yield DATA message payloads in order until clean FIN (EOF) or cancellation
/// (`BrokenPipe` / `ConnectionReset`).
pub struct MuxStreamIo {
    stream: MuxStream,
    read_buf: Bytes,
    read_eof: bool,
    read_err: Option<io::ErrorKind>,
    write_high_water: usize,
    read_waiter: Option<Pin<Box<tokio::sync::futures::OwnedNotified>>>,
    write_waiter: Option<Pin<Box<tokio::sync::futures::OwnedNotified>>>,
    pending_writes: VecDeque<oneshot::Receiver<Result<(), HublinkError>>>,
}

impl MuxStreamIo {
    pub fn new(stream: MuxStream) -> Self {
        let write_high_water = {
            let guard = stream.inner().lock().unwrap_or_else(|e| e.into_inner());
            guard.initial_stream_window.max(64 * 1024)
        };
        let (read_eof, read_err) = match stream.phase {
            RecvPhase::Ended => (true, None),
            RecvPhase::Cancelled => (false, Some(io::ErrorKind::ConnectionReset)),
            RecvPhase::Receiving => (false, None),
        };
        Self {
            stream,
            read_buf: Bytes::new(),
            read_eof,
            read_err,
            write_high_water,
            read_waiter: None,
            write_waiter: None,
            pending_writes: VecDeque::new(),
        }
    }

    pub fn stream(&self) -> &MuxStream {
        &self.stream
    }

    pub fn into_inner(self) -> MuxStream {
        self.stream
    }
}

impl AsyncRead for MuxStreamIo {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if !self.read_buf.is_empty() {
            let n = buf.remaining().min(self.read_buf.len());
            buf.put_slice(&self.read_buf[..n]);
            self.read_buf.advance(n);
            return Poll::Ready(Ok(()));
        }
        if let Some(kind) = self.read_err {
            return Poll::Ready(Err(io::Error::new(kind, "hublink stream cancelled")));
        }
        if self.read_eof {
            return Poll::Ready(Ok(()));
        }

        loop {
            // Arm notification before checking state to guarantee zero missed wakeups.
            let mut waiter = self
                .read_waiter
                .take()
                .unwrap_or_else(|| Box::pin(self.stream.recv_notify.clone().notified_owned()));
            waiter.as_mut().enable();

            let (ev, wake, retired) = {
                let mut guard = self.stream.inner.lock().unwrap_or_else(|e| e.into_inner());
                let (ev, wake) = guard.poll_stream_recv(self.stream.id);
                let retired = ev.is_none() && guard.is_stream_closed(self.stream.id);
                (ev, wake, retired)
            };
            if wake {
                self.stream.wake_driver.notify_one();
            }

            match ev {
                Some(StreamEvent::Message(msg)) => {
                    if msg.data.is_empty() {
                        continue;
                    }
                    let n = buf.remaining().min(msg.data.len());
                    buf.put_slice(&msg.data[..n]);
                    if n < msg.data.len() {
                        self.read_buf = msg.data.slice(n..);
                    }
                    return Poll::Ready(Ok(()));
                }
                Some(StreamEvent::End) => {
                    self.read_eof = true;
                    return Poll::Ready(Ok(()));
                }
                Some(StreamEvent::Cancelled { code, reason }) => {
                    self.read_err = Some(io::ErrorKind::ConnectionReset);
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::ConnectionReset,
                        format!("hublink stream cancelled ({}): {reason}", code.as_u8()),
                    )));
                }
                None if retired => {
                    self.read_eof = true;
                    return Poll::Ready(Ok(()));
                }
                None => match waiter.as_mut().poll(cx) {
                    Poll::Ready(()) => continue,
                    Poll::Pending => {
                        self.read_waiter = Some(waiter);
                        return Poll::Pending;
                    }
                },
            }
        }
    }
}

impl AsyncWrite for MuxStreamIo {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        loop {
            let mut waiter = self
                .write_waiter
                .take()
                .unwrap_or_else(|| Box::pin(self.stream.write_notify().notified_owned()));
            waiter.as_mut().enable();

            let (can_write, max_chunk, stream_err) = {
                let guard = self
                    .stream
                    .inner()
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let max_chunk = guard.max_payload.max(1);
                match guard.stream_write_state(self.stream.id) {
                    Ok(queued_bytes) => (queued_bytes < self.write_high_water, max_chunk, None),
                    Err(err) => (false, max_chunk, Some(err)),
                }
            };

            if let Some(err) = stream_err {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    err.to_string(),
                )));
            }

            if can_write {
                let take = buf.len().min(max_chunk);
                let data = Bytes::copy_from_slice(&buf[..take]);
                let (tx, rx) = oneshot::channel();
                let res = {
                    let mut guard = self
                        .stream
                        .inner()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    guard.enqueue_stream_item(
                        self.stream.id,
                        OutboundItem {
                            kind: OutboundKind::Data,
                            data,
                            aux: 0,
                            fin: false,
                            offset: 0,
                            done: Some(tx),
                        },
                    )
                };
                match res {
                    Ok(()) => {
                        self.pending_writes.push_back(rx);
                        // Prune already-completed write receipts so the queue stays bounded.
                        while let Some(front) = self.pending_writes.front_mut() {
                            match front.try_recv() {
                                Ok(Ok(())) => {
                                    self.pending_writes.pop_front();
                                }
                                Ok(Err(e)) => {
                                    self.pending_writes.pop_front();
                                    return Poll::Ready(Err(io::Error::new(
                                        io::ErrorKind::BrokenPipe,
                                        e.to_string(),
                                    )));
                                }
                                Err(oneshot::error::TryRecvError::Empty) => break,
                                Err(oneshot::error::TryRecvError::Closed) => {
                                    self.pending_writes.pop_front();
                                    return Poll::Ready(Err(io::Error::new(
                                        io::ErrorKind::BrokenPipe,
                                        "hublink stream closed",
                                    )));
                                }
                            }
                        }
                        self.stream.wake_driver().notify_one();
                        return Poll::Ready(Ok(take));
                    }
                    Err(err) => {
                        return Poll::Ready(Err(io::Error::new(
                            io::ErrorKind::BrokenPipe,
                            err.to_string(),
                        )));
                    }
                }
            }

            match waiter.as_mut().poll(cx) {
                Poll::Ready(()) => continue,
                Poll::Pending => {
                    self.write_waiter = Some(waiter);
                    return Poll::Pending;
                }
            }
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        while let Some(front) = self.pending_writes.front_mut() {
            match Pin::new(front).poll(cx) {
                Poll::Ready(Ok(Ok(()))) => {
                    self.pending_writes.pop_front();
                }
                Poll::Ready(Ok(Err(e))) => {
                    self.pending_writes.pop_front();
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        e.to_string(),
                    )));
                }
                Poll::Ready(Err(_)) => {
                    self.pending_writes.pop_front();
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "hublink stream closed",
                    )));
                }
                Poll::Pending => return Poll::Pending,
            }
        }
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.as_mut().poll_flush(cx)?.is_pending() {
            return Poll::Pending;
        }
        self.stream.end();
        Poll::Ready(Ok(()))
    }
}
