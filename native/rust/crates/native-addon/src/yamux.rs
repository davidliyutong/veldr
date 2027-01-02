use std::collections::VecDeque;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use bytes::{Buf, Bytes};
use napi::bindgen_prelude::{within_runtime_if_available, Buffer, Uint8Array};
use napi::Result;
use napi_derive::napi;
use net_yamux::{
    Config as YamuxConfig, YamuxRecvStream, YamuxSendStream, YamuxSession, YamuxStream,
    YamuxStreamControl,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use crate::error::{coded_error, yamux_error};
use crate::splice::{register_splice_handle, unregister_splice_handle, RecvSide, SpliceEndpoint};

const CHANNEL_HIGH_WATER: usize = 2 << 20; // 2 MiB
const CHANNEL_LOW_WATER: usize = 512 << 10; // 512 KiB

struct BufQueue {
    chunks: VecDeque<Bytes>,
    bytes: usize,
    eof: bool,
    waker: Option<Waker>,
}

impl BufQueue {
    fn new() -> Self {
        Self {
            chunks: VecDeque::new(),
            bytes: 0,
            eof: false,
            waker: None,
        }
    }
}

/// Bounded bidirectional byte channel bridging JS Node streams (`Duplex`) into
/// any Tokio `AsyncRead + AsyncWrite` protocol (`net-yamux`, `net-hublink`).
pub(crate) struct ChannelBridge {
    in_q: Arc<Mutex<BufQueue>>,
    in_writable_notify: Arc<Notify>,
    out_q: Arc<Mutex<BufQueue>>,
    out_readable_notify: Arc<Notify>,
}

pub(crate) struct ChannelIo {
    in_q: Arc<Mutex<BufQueue>>,
    in_writable_notify: Arc<Notify>,
    out_q: Arc<Mutex<BufQueue>>,
    out_readable_notify: Arc<Notify>,
}

impl Drop for ChannelIo {
    fn drop(&mut self) {
        {
            let mut q = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
            q.eof = true;
        }
        self.out_readable_notify.notify_waiters();
    }
}

impl ChannelBridge {
    pub(crate) fn new_pair() -> (Self, ChannelIo) {
        let in_q = Arc::new(Mutex::new(BufQueue::new()));
        let in_writable_notify = Arc::new(Notify::new());
        let out_q = Arc::new(Mutex::new(BufQueue::new()));
        let out_readable_notify = Arc::new(Notify::new());

        let bridge = Self {
            in_q: in_q.clone(),
            in_writable_notify: in_writable_notify.clone(),
            out_q: out_q.clone(),
            out_readable_notify: out_readable_notify.clone(),
        };
        let io = ChannelIo {
            in_q,
            in_writable_notify,
            out_q,
            out_readable_notify,
        };
        (bridge, io)
    }

    /// Pushes inbound wire bytes from JS into Rust; returns `false` when the
    /// bounded queue reaches high-water so JS pauses its source stream.
    pub(crate) fn push_inbound(&self, data: &[u8]) -> bool {
        if data.is_empty() {
            return true;
        }
        let mut q = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
        if q.eof {
            return false;
        }
        q.chunks.push_back(Bytes::copy_from_slice(data));
        q.bytes += data.len();
        if let Some(w) = q.waker.take() {
            w.wake();
        }
        q.bytes < CHANNEL_HIGH_WATER
    }

    pub(crate) async fn wait_inbound_writable(&self) {
        loop {
            let notified = self.in_writable_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let q = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
                if q.eof || q.bytes <= CHANNEL_LOW_WATER {
                    return;
                }
            }
            notified.await;
        }
    }

    pub(crate) fn end_inbound(&self) {
        let mut q = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
        q.eof = true;
        if let Some(w) = q.waker.take() {
            w.wake();
        }
        self.in_writable_notify.notify_waiters();
    }

    /// Pulls and coalesces available outbound wire chunks from Rust for JS to write.
    pub(crate) async fn pull_outbound(&self) -> Option<Vec<u8>> {
        loop {
            let notified = self.out_readable_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();

            let (chunk, wake) = {
                let mut q = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
                if !q.chunks.is_empty() {
                    let out = if q.chunks.len() == 1 {
                        let first = q.chunks.pop_front().unwrap();
                        q.bytes = 0;
                        first.to_vec()
                    } else {
                        let mut merged = Vec::with_capacity(q.bytes);
                        while let Some(c) = q.chunks.pop_front() {
                            merged.extend_from_slice(&c);
                        }
                        q.bytes = 0;
                        merged
                    };
                    let wake = q.waker.take();
                    (Some(out), wake)
                } else if q.eof {
                    return None;
                } else {
                    (None, None)
                }
            };
            if let Some(w) = wake {
                w.wake();
            }
            if let Some(bytes) = chunk {
                return Some(bytes);
            }
            notified.await;
        }
    }
}

impl AsyncRead for ChannelIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let mut q = self.in_q.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(front) = q.chunks.front_mut() {
            let n = buf.remaining().min(front.len());
            buf.put_slice(&front[..n]);
            front.advance(n);
            let empty = front.is_empty();
            q.bytes = q.bytes.saturating_sub(n);
            if empty {
                q.chunks.pop_front();
            }
            if q.bytes <= CHANNEL_LOW_WATER {
                self.in_writable_notify.notify_waiters();
            }
            return Poll::Ready(Ok(()));
        }
        if q.eof {
            return Poll::Ready(Ok(()));
        }
        q.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

impl AsyncWrite for ChannelIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        let mut q = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
        if q.eof {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "transport closed",
            )));
        }
        if q.bytes >= CHANNEL_HIGH_WATER {
            q.waker = Some(cx.waker().clone());
            return Poll::Pending;
        }
        q.chunks.push_back(Bytes::copy_from_slice(buf));
        q.bytes += buf.len();
        drop(q);
        self.out_readable_notify.notify_one();
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        {
            let mut q = self.out_q.lock().unwrap_or_else(|e| e.into_inner());
            q.eof = true;
        }
        self.out_readable_notify.notify_waiters();
        Poll::Ready(Ok(()))
    }
}

#[napi(object)]
pub struct NativeYamuxConfig {
    pub max_stream_window: Option<u32>,
    pub accept_backlog: Option<u32>,
    pub keep_alive_ms: Option<u32>,
    pub write_timeout_ms: Option<u32>,
    pub stream_open_timeout_ms: Option<u32>,
    pub stream_close_timeout_ms: Option<u32>,
}

#[napi]
pub struct NativeYamuxSession {
    session: YamuxSession,
    bridge: Option<Arc<ChannelBridge>>,
}

impl Drop for NativeYamuxSession {
    fn drop(&mut self) {
        self.session.close();
        if let Some(bridge) = &self.bridge {
            bridge.end_inbound();
        }
    }
}

fn yamux_config(opts: Option<NativeYamuxConfig>) -> YamuxConfig {
    let mut cfg = YamuxConfig::default();
    if let Some(o) = opts {
        if let Some(v) = o.max_stream_window {
            cfg.max_stream_window = v;
        }
        if let Some(v) = o.accept_backlog {
            cfg.accept_backlog = v as usize;
        }
        if let Some(v) = o.keep_alive_ms {
            cfg.keep_alive = Duration::from_millis(u64::from(v));
        }
        if let Some(v) = o.write_timeout_ms {
            cfg.write_timeout = Duration::from_millis(u64::from(v));
        }
        if let Some(v) = o.stream_open_timeout_ms {
            cfg.stream_open_timeout = Duration::from_millis(u64::from(v));
        }
        if let Some(v) = o.stream_close_timeout_ms {
            cfg.stream_close_timeout = Duration::from_millis(u64::from(v));
        }
    }

    cfg
}

impl NativeYamuxSession {
    pub(crate) fn from_pipes(
        pipes: net_process::Pipes,
        opts: NativeYamuxConfig,
        child: Arc<net_process::Running>,
    ) -> Result<Self> {
        within_runtime_if_available(|| {
            let io = tokio::io::join(pipes.input, pipes.output);
            let session =
                YamuxSession::client(io, yamux_config(Some(opts))).map_err(yamux_error)?;
            let closed = session.clone();
            tokio::spawn(async move {
                closed.closed().await;
                // Dropping yamux's writer sends EOF after accepted writes.
                if tokio::time::timeout(Duration::from_secs(1), child.exited())
                    .await
                    .is_err()
                {
                    child.stop();
                }
            });
            Ok(Self {
                session,
                bridge: None,
            })
        })
    }
}

#[napi]
impl NativeYamuxSession {
    #[napi(constructor)]
    pub fn new(client: bool, opts: Option<NativeYamuxConfig>) -> Result<Self> {
        let cfg = yamux_config(opts);
        let (bridge, io) = ChannelBridge::new_pair();
        let session = within_runtime_if_available(|| {
            if client {
                YamuxSession::client(io, cfg)
            } else {
                YamuxSession::server(io, cfg)
            }
        })
        .map_err(yamux_error)?;

        Ok(Self {
            session,
            bridge: Some(Arc::new(bridge)),
        })
    }

    #[napi(getter)]
    pub fn is_closed(&self) -> bool {
        self.session.is_closed()
    }

    #[napi(getter)]
    pub fn num_streams(&self) -> u32 {
        self.session.num_streams() as u32
    }

    #[napi]
    pub fn push_wire(&self, chunk: Uint8Array) -> bool {
        self.bridge
            .as_ref()
            .is_some_and(|bridge| bridge.push_inbound(chunk.as_ref()))
    }

    #[napi]
    pub async fn wait_wire_writable(&self) {
        if let Some(bridge) = &self.bridge {
            bridge.wait_inbound_writable().await;
        }
    }

    #[napi]
    pub fn end_wire(&self) {
        if let Some(bridge) = &self.bridge {
            bridge.end_inbound();
        }
    }

    #[napi]
    pub async fn pull_wire(&self) -> Option<Buffer> {
        self.bridge
            .as_ref()?
            .pull_outbound()
            .await
            .map(Buffer::from)
    }

    #[napi]
    pub async fn open_stream(&self) -> Result<NativeYamuxStream> {
        let st = self.session.open_stream().await.map_err(yamux_error)?;
        Ok(NativeYamuxStream::from_stream(st))
    }

    #[napi]
    pub async fn accept_stream(&self) -> Result<NativeYamuxStream> {
        let st = self.session.accept_stream().await.map_err(yamux_error)?;
        Ok(NativeYamuxStream::from_stream(st))
    }

    #[napi]
    pub async fn ping(&self, timeout_ms: Option<u32>) -> Result<f64> {
        let dur = match timeout_ms {
            Some(ms) if ms > 0 => self
                .session
                .ping_with_timeout(Duration::from_millis(u64::from(ms)))
                .await
                .map_err(yamux_error)?,
            _ => self.session.ping().await.map_err(yamux_error)?,
        };
        Ok(dur.as_secs_f64() * 1000.0)
    }

    #[napi]
    pub fn go_away(&self) {
        self.session.go_away();
    }

    #[napi]
    pub fn close(&self) {
        self.session.close();
        if let Some(bridge) = &self.bridge {
            bridge.end_inbound();
        }
    }

    #[napi]
    pub async fn wait_closed(&self) -> Option<String> {
        self.session
            .closed()
            .await
            .map(|e| format!("[{}] {e}", e.code()))
    }
}

struct YamuxStreamState {
    control: YamuxStreamControl,
    recv: Arc<tokio::sync::Mutex<RecvSide<YamuxRecvStream>>>,
    send: Arc<tokio::sync::Mutex<Option<YamuxSendStream>>>,
    reset_cancel: CancellationToken,
    splice_cancel: CancellationToken,
    splicing: Arc<AtomicBool>,
    unread_for_splice: Arc<Mutex<Vec<u8>>>,
}

#[napi]
pub struct NativeYamuxStream {
    id: u32,
    splice_handle: u32,
    state: Arc<YamuxStreamState>,
}

impl NativeYamuxStream {
    fn from_stream(stream: YamuxStream) -> Self {
        let id = stream.id();
        let control = stream.control();
        let (recv, send) = stream.into_split();
        let state = Arc::new(YamuxStreamState {
            control: control.clone(),
            recv: Arc::new(tokio::sync::Mutex::new(RecvSide::open(recv))),
            send: Arc::new(tokio::sync::Mutex::new(Some(send))),
            reset_cancel: CancellationToken::new(),
            splice_cancel: CancellationToken::new(),
            splicing: Arc::new(AtomicBool::new(false)),
            unread_for_splice: Arc::new(Mutex::new(Vec::new())),
        });

        let st_for_splice = state.clone();
        let splice_handle = register_splice_handle(Box::new(move || {
            Box::pin(async move {
                st_for_splice.splicing.store(true, Ordering::Release);
                st_for_splice.splice_cancel.cancel();

                let mut recv_guard = st_for_splice.recv.lock().await;
                let mut send_guard = st_for_splice.send.lock().await;
                let unread = {
                    let mut u = st_for_splice
                        .unread_for_splice
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    std::mem::take(&mut *u)
                };
                let reader = recv_guard
                    .take_reader(unread, |recv| recv)
                    .ok_or_else(|| coded_error("ESTREAMCLOSED", "yamux recv stream unavailable"))?;
                let send_stream = send_guard
                    .take()
                    .ok_or_else(|| coded_error("ESTREAMCLOSED", "yamux send stream unavailable"))?;

                let ctl = st_for_splice.control.clone();
                Ok(SpliceEndpoint {
                    reader,
                    writer: Box::new(send_stream),
                    reset: Box::new(move |_| ctl.reset()),
                })
            })
        }));

        Self {
            id,
            splice_handle,
            state,
        }
    }
}

impl Drop for NativeYamuxStream {
    fn drop(&mut self) {
        let unclaimed = unregister_splice_handle(self.splice_handle);
        if unclaimed && self.state.splicing.load(Ordering::Acquire) {
            self.state.control.reset();
        }
    }
}

#[napi]
impl NativeYamuxStream {
    #[napi(getter)]
    pub fn id(&self) -> u32 {
        self.id
    }

    #[napi(getter)]
    pub fn splice_handle(&self) -> u32 {
        self.splice_handle
    }

    #[napi]
    pub fn prepare_splice(&self) {
        self.state.splicing.store(true, Ordering::Release);
        self.state.splice_cancel.cancel();
    }

    #[napi]
    pub async fn read(&self, max_bytes: Option<u32>) -> Result<Option<Buffer>> {
        let cap = (max_bytes.unwrap_or(65_536) as usize).clamp(1, 1 << 20);
        let mut guard = self.state.recv.lock().await;
        if self.state.splicing.load(Ordering::Acquire) {
            return Ok(None);
        }
        let Some((recv, buf)) = guard.prepare_read(cap) else {
            return Ok(None);
        };
        let read_len = buf.len();
        let res = tokio::select! {
            biased;
            _ = self.state.splice_cancel.cancelled() => {
                return Ok(None);
            }
            _ = self.state.reset_cancel.cancelled() => {
                guard.close();
                return Err(coded_error("ECONNRESET", "stream reset"));
            }
            r = recv.read(buf) => r,
        };

        match res {
            Ok(0) => {
                *guard = RecvSide::Eof;
                Ok(None)
            }
            Ok(n) => {
                if self.state.splicing.load(Ordering::Acquire) {
                    guard.complete_read(n, cap, read_len, |bytes| {
                        let mut u = self
                            .state
                            .unread_for_splice
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        u.extend_from_slice(bytes);
                    });
                    return Ok(None);
                }
                let out = guard.complete_read(n, cap, read_len, |bytes| Buffer::from(bytes));
                Ok(Some(out))
            }
            Err(e) => {
                guard.close();
                if e.kind() == io::ErrorKind::ConnectionReset {
                    Err(coded_error("ECONNRESET", e))
                } else {
                    Err(coded_error("ESESSIONSHUTDOWN", e))
                }
            }
        }
    }

    #[napi]
    pub async fn write(&self, data: Uint8Array) -> Result<()> {
        let bytes = data.as_ref().to_vec();
        if bytes.is_empty() {
            return Ok(());
        }
        let mut guard = self.state.send.lock().await;
        let Some(send) = guard.as_mut() else {
            return Err(coded_error("ESTREAMCLOSED", "stream closed"));
        };
        let res = tokio::select! {
            biased;
            _ = self.state.reset_cancel.cancelled() => {
                guard.take();
                return Err(coded_error("ECONNRESET", "stream reset"));
            }
            r = send.write_all(&bytes) => r,
        };
        res.map_err(|e| {
            guard.take();
            if e.kind() == io::ErrorKind::ConnectionReset {
                coded_error("ECONNRESET", e)
            } else {
                coded_error("ESTREAMCLOSED", e)
            }
        })
    }

    #[napi]
    pub fn grow_window(&self, bytes: u32) {
        self.state.control.grow_window(bytes);
    }

    #[napi]
    pub fn finish(&self) {
        self.state.control.close_write();
    }

    #[napi]
    pub fn reset(&self) {
        self.state.reset_cancel.cancel();
        self.state.control.reset();
        unregister_splice_handle(self.splice_handle);
    }
}
