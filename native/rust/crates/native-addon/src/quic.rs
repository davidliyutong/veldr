use std::io::{self, Cursor};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use napi::bindgen_prelude::{spawn, Buffer, Uint8Array};
use napi::Result;
use napi_derive::napi;
use net_quic::{
    parse_spki_sha256, DialConfig, ListenConfig, QuicIdentity, QuicListener, QuicRecvStream,
    QuicSendStream, QuicSession, QuicStream, DEFAULT_ACCEPT_TIMEOUT, DEFAULT_DIAL_TIMEOUT,
    STREAM_ERR_RESET,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio_util::sync::CancellationToken;

use crate::error::{coded_error, quic_error};
use crate::splice::{register_splice_handle, unregister_splice_handle, SpliceEndpoint};

#[napi(object)]
pub struct NativeQuicListenOptions {
    pub bind: Option<String>,
    pub peer_spki_sha256: String,
    pub token: String,
    pub accept_timeout_ms: Option<u32>,
}

#[napi(object)]
pub struct NativeQuicDialOptions {
    pub addr: String,
    pub peer_spki_sha256: String,
    pub token: String,
    pub timeout_ms: Option<u32>,
}

#[napi]
pub struct NativeQuicPeer {
    identity: QuicIdentity,
}

#[napi]
impl NativeQuicPeer {
    #[napi(constructor)]
    pub fn new() -> Result<Self> {
        let identity = QuicIdentity::generate().map_err(quic_error)?;
        Ok(Self { identity })
    }

    #[napi(getter)]
    pub fn spki_sha256(&self) -> String {
        self.identity.spki_sha256_hex().to_string()
    }

    #[napi]
    pub async fn listen(&self, opts: NativeQuicListenOptions) -> Result<NativeQuicListenHandle> {
        let peer_spki = parse_spki_sha256(&opts.peer_spki_sha256).map_err(quic_error)?;
        let mut cfg = ListenConfig::new(self.identity.clone(), peer_spki, opts.token.into_bytes());
        cfg.bind = opts.bind;
        cfg.accept_timeout = opts
            .accept_timeout_ms
            .map(|ms| Duration::from_millis(u64::from(ms)))
            .unwrap_or(DEFAULT_ACCEPT_TIMEOUT);

        let listener = QuicListener::bind(cfg).await.map_err(quic_error)?;
        let info = listener.info().clone();
        Ok(NativeQuicListenHandle {
            port: u32::from(info.port),
            addr: info.addr.to_string(),
            spki_sha256: info.spki_sha256,
            listener: Arc::new(tokio::sync::Mutex::new(Some(listener))),
            cancel: CancellationToken::new(),
        })
    }

    #[napi]
    pub async fn dial(&self, opts: NativeQuicDialOptions) -> Result<NativeQuicSession> {
        let peer_spki = parse_spki_sha256(&opts.peer_spki_sha256).map_err(quic_error)?;
        let addr = resolve_udp_addr(&opts.addr).await?;
        let mut cfg = DialConfig::new(
            addr,
            self.identity.clone(),
            peer_spki,
            opts.token.into_bytes(),
        );
        cfg.timeout = opts
            .timeout_ms
            .map(|ms| Duration::from_millis(u64::from(ms)))
            .unwrap_or(DEFAULT_DIAL_TIMEOUT);

        let session = QuicSession::dial(cfg).await.map_err(quic_error)?;
        Ok(NativeQuicSession::new(session))
    }
}

async fn resolve_udp_addr(raw: &str) -> Result<SocketAddr> {
    if let Ok(sa) = raw.parse::<SocketAddr>() {
        return Ok(sa);
    }
    let mut addrs = tokio::net::lookup_host(raw)
        .await
        .map_err(|e| coded_error("dial_failed", format!("resolve {raw:?}: {e}")))?;
    addrs
        .next()
        .ok_or_else(|| coded_error("dial_failed", format!("no addresses resolved for {raw:?}")))
}

#[napi]
pub struct NativeQuicListenHandle {
    port: u32,
    addr: String,
    spki_sha256: String,
    listener: Arc<tokio::sync::Mutex<Option<QuicListener>>>,
    cancel: CancellationToken,
}

#[napi]
impl NativeQuicListenHandle {
    #[napi(getter)]
    pub fn port(&self) -> u32 {
        self.port
    }

    #[napi(getter)]
    pub fn addr(&self) -> String {
        self.addr.clone()
    }

    #[napi(getter)]
    pub fn spki_sha256(&self) -> String {
        self.spki_sha256.clone()
    }

    #[napi]
    pub async fn accept(&self) -> Result<NativeQuicSession> {
        let listener = {
            let mut guard = self.listener.lock().await;
            guard
                .take()
                .ok_or_else(|| coded_error("closed", "quic listener already consumed or closed"))?
        };
        let cancel = self.cancel.clone();
        let mut accept_fut = Box::pin(listener.accept());
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                drop(accept_fut);
                Err(coded_error("closed", "quic listener closed"))
            }
            res = &mut accept_fut => {
                let session = res.map_err(quic_error)?;
                Ok(NativeQuicSession::new(session))
            }
        }
    }

    #[napi]
    pub fn close(&self) {
        self.cancel.cancel();
        if let Ok(mut guard) = self.listener.try_lock() {
            guard.take();
        }
    }
}

#[napi]
pub struct NativeQuicSession {
    session: QuicSession,
    remote_addr: String,
}

impl NativeQuicSession {
    fn new(session: QuicSession) -> Self {
        let remote_addr = session.remote_addr().to_string();
        Self {
            session,
            remote_addr,
        }
    }
}

#[napi]
impl NativeQuicSession {
    #[napi(getter)]
    pub fn remote_addr(&self) -> String {
        self.remote_addr.clone()
    }

    #[napi(getter)]
    pub fn is_closed(&self) -> bool {
        self.session.is_closed()
    }

    #[napi]
    pub async fn open_stream(&self) -> Result<NativeQuicStream> {
        let stream = self.session.open_stream().await.map_err(quic_error)?;
        Ok(NativeQuicStream::from_stream(stream))
    }

    #[napi]
    pub async fn accept_stream(&self) -> Result<NativeQuicStream> {
        let stream = self.session.accept_stream().await.map_err(quic_error)?;
        Ok(NativeQuicStream::from_stream(stream))
    }

    #[napi]
    pub async fn wait_closed(&self) -> String {
        self.session.closed().await.as_reason_string()
    }

    #[napi]
    pub fn close(&self, reason: Option<String>) {
        self.session
            .close_graceful(reason.as_deref().unwrap_or("shutdown"));
    }
}

/// Wraps a spliced `QuicRecvStream` so dropping it before observing clean EOF
/// sends QUIC `STOP_SENDING(STREAM_ERR_RESET)` instead of code 0.
struct SpliceQuicRecv {
    inner: QuicRecvStream,
    eof: bool,
}

impl AsyncRead for SpliceQuicRecv {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let poll = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &poll {
            if buf.filled().len() == before && buf.remaining() > 0 {
                self.eof = true;
            }
        }
        poll
    }
}

impl Drop for SpliceQuicRecv {
    fn drop(&mut self) {
        if !self.eof {
            self.inner.stop(STREAM_ERR_RESET);
        }
    }
}

/// Wraps a spliced `QuicSendStream` so dropping it before clean `poll_shutdown`
/// sends QUIC `RESET_STREAM(STREAM_ERR_RESET)` instead of quinn's default clean FIN.
struct SpliceQuicSend {
    inner: QuicSendStream,
    finished: bool,
}

impl AsyncWrite for SpliceQuicSend {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let poll = Pin::new(&mut self.inner).poll_shutdown(cx);
        if let Poll::Ready(Ok(())) = &poll {
            self.finished = true;
        }
        poll
    }
}

impl Drop for SpliceQuicSend {
    fn drop(&mut self) {
        if !self.finished {
            self.inner.reset(STREAM_ERR_RESET);
        }
    }
}

struct QuicStreamState {
    recv: Arc<tokio::sync::Mutex<Option<QuicRecvStream>>>,
    send: Arc<tokio::sync::Mutex<Option<QuicSendStream>>>,
    reset_cancel: CancellationToken,
    splice_cancel: CancellationToken,
    splicing: Arc<AtomicBool>,
    reset_code: Arc<AtomicU32>,
    unread_for_splice: Arc<std::sync::Mutex<Vec<u8>>>,
}

#[napi]
pub struct NativeQuicStream {
    id: f64,
    splice_handle: u32,
    state: Arc<QuicStreamState>,
}

impl NativeQuicStream {
    fn from_stream(stream: QuicStream) -> Self {
        let id = stream.id() as f64;
        let (recv, send) = stream.into_split();
        let state = Arc::new(QuicStreamState {
            recv: Arc::new(tokio::sync::Mutex::new(Some(recv))),
            send: Arc::new(tokio::sync::Mutex::new(Some(send))),
            reset_cancel: CancellationToken::new(),
            splice_cancel: CancellationToken::new(),
            splicing: Arc::new(AtomicBool::new(false)),
            reset_code: Arc::new(AtomicU32::new(STREAM_ERR_RESET)),
            unread_for_splice: Arc::new(std::sync::Mutex::new(Vec::new())),
        });

        let st_for_splice = state.clone();
        let splice_handle = register_splice_handle(Box::new(move || {
            Box::pin(async move {
                st_for_splice.splicing.store(true, Ordering::Release);
                st_for_splice.splice_cancel.cancel();

                let mut recv_guard = st_for_splice.recv.lock().await;
                let mut send_guard = st_for_splice.send.lock().await;
                let recv_stream = recv_guard
                    .take()
                    .ok_or_else(|| coded_error("stream_closed", "quic recv stream unavailable"))?;
                let send_stream = send_guard
                    .take()
                    .ok_or_else(|| coded_error("stream_closed", "quic send stream unavailable"))?;

                let unread = {
                    let mut u = st_for_splice
                        .unread_for_splice
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    std::mem::take(&mut *u)
                };

                let recv_wrapped = SpliceQuicRecv {
                    inner: recv_stream,
                    eof: false,
                };
                let send_wrapped = SpliceQuicSend {
                    inner: send_stream,
                    finished: false,
                };

                let reader: Box<dyn AsyncRead + Send + Unpin> = if unread.is_empty() {
                    Box::new(recv_wrapped)
                } else {
                    Box::new(Cursor::new(unread).chain(recv_wrapped))
                };

                // Dropping SpliceQuicSend / SpliceQuicRecv before clean shutdown/EOF
                // emits RESET_STREAM / STOP_SENDING(STREAM_ERR_RESET).
                Ok(SpliceEndpoint {
                    reader,
                    writer: Box::new(send_wrapped),
                    reset: Box::new(|_| {}),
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

impl Drop for NativeQuicStream {
    fn drop(&mut self) {
        let unclaimed = unregister_splice_handle(self.splice_handle);
        // If JS called prepareSplice() and dropped the handle before
        // spliceStreams() claimed it from the registry, abort cleanly with
        // RESET_STREAM / STOP_SENDING instead of letting quinn send a clean FIN.
        if unclaimed && self.state.splicing.load(Ordering::Acquire) {
            let code = self.state.reset_code.load(Ordering::Acquire);
            if let Ok(mut guard) = self.state.send.try_lock() {
                if let Some(mut send) = guard.take() {
                    send.reset(code);
                }
            } else {
                let send_arc = self.state.send.clone();
                spawn(async move {
                    let mut guard = send_arc.lock().await;
                    if let Some(mut send) = guard.take() {
                        send.reset(code);
                    }
                });
            }
            if let Ok(mut guard) = self.state.recv.try_lock() {
                if let Some(mut recv) = guard.take() {
                    recv.stop(code);
                }
            } else {
                let recv_arc = self.state.recv.clone();
                spawn(async move {
                    let mut guard = recv_arc.lock().await;
                    if let Some(mut recv) = guard.take() {
                        recv.stop(code);
                    }
                });
            }
        }
    }
}

#[napi]
impl NativeQuicStream {
    #[napi(getter)]
    pub fn id(&self) -> f64 {
        self.id
    }

    #[napi(getter)]
    pub fn splice_handle(&self) -> u32 {
        self.splice_handle
    }

    /// Marks this stream as handing off to `spliceStreams` and cancels any
    /// in-flight JS `read()` without consuming bytes.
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
        let Some(recv) = guard.as_mut() else {
            return Ok(None);
        };
        let mut buf = vec![0u8; cap];
        let res = tokio::select! {
            biased;
            _ = self.state.splice_cancel.cancelled() => {
                return Ok(None);
            }
            _ = self.state.reset_cancel.cancelled() => {
                let code = self.state.reset_code.load(Ordering::Acquire);
                recv.stop(code);
                guard.take();
                return Err(coded_error("ECONNRESET", "quic stream reset"));
            }
            r = recv.read(&mut buf) => r,
        };

        match res {
            Ok(0) => {
                guard.take();
                Ok(None)
            }
            Ok(n) => {
                buf.truncate(n);
                if self.state.splicing.load(Ordering::Acquire) {
                    let mut u = self
                        .state
                        .unread_for_splice
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    u.extend_from_slice(&buf);
                    return Ok(None);
                }
                Ok(Some(Buffer::from(buf)))
            }
            Err(e) => {
                guard.take();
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
            return Err(coded_error(
                "ESTREAMCLOSED",
                "quic stream write side closed",
            ));
        };
        let res = tokio::select! {
            biased;
            _ = self.state.reset_cancel.cancelled() => {
                let code = self.state.reset_code.load(Ordering::Acquire);
                send.reset(code);
                guard.take();
                return Err(coded_error("ECONNRESET", "quic stream reset"));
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
    pub fn finish(&self) {
        if let Ok(mut guard) = self.state.send.try_lock() {
            if let Some(mut send) = guard.take() {
                let _ = send.finish();
            }
            return;
        }
        let send_arc = self.state.send.clone();
        spawn(async move {
            let mut guard = send_arc.lock().await;
            if let Some(mut send) = guard.take() {
                let _ = send.finish();
            }
        });
    }

    #[napi]
    pub fn reset(&self, code: Option<u32>) {
        let c = code.unwrap_or(STREAM_ERR_RESET);
        self.state.reset_code.store(c, Ordering::Release);
        self.state.reset_cancel.cancel();
        unregister_splice_handle(self.splice_handle);
        if let Ok(mut guard) = self.state.send.try_lock() {
            if let Some(mut send) = guard.take() {
                send.reset(c);
            }
        } else {
            let send_arc = self.state.send.clone();
            spawn(async move {
                let mut guard = send_arc.lock().await;
                if let Some(mut send) = guard.take() {
                    send.reset(c);
                }
            });
        }
        if let Ok(mut guard) = self.state.recv.try_lock() {
            if let Some(mut recv) = guard.take() {
                recv.stop(c);
            }
        } else {
            let recv_arc = self.state.recv.clone();
            spawn(async move {
                let mut guard = recv_arc.lock().await;
                if let Some(mut recv) = guard.take() {
                    recv.stop(c);
                }
            });
        }
    }
}
