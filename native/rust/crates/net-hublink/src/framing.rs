//! L0 byte-stream length-prefixed framing (`[u32be length][body]`),
//! `DIAL_RELAY_MAGIC` detection, and async `ByteStreamTransport` over any
//! `tokio::io::{AsyncRead, AsyncWrite}` (WSS, SSH, Unix sockets, stdio).

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::{Buf, BufMut, Bytes, BytesMut};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, Notify};

use crate::error::FramingError;
use crate::transport::{
    L0Event, L0Sender, L0Transport, LaneClass, SendOutcome, TransportKind, MIN_MAX_MESSAGE,
};

/// 4-byte big-endian length prefix size.
pub const LENGTH_PREFIX_BYTES: usize = 4;

/// 8-byte preamble sent by a dial relay immediately after connecting to a local
/// socket (`b"HLRLY\x01\x00\x00"`). Starts with `0x48` (`'H'`), which cannot
/// collide with a valid `u32be` frame length `<= 65536`.
pub const DIAL_RELAY_MAGIC: [u8; 8] = *b"HLRLY\x01\x00\x00";

/// Default outbound high-water mark for `ByteStreamTransport` (1 MiB).
pub const DEFAULT_STREAM_HIGH_WATER: usize = 1 << 20;

/// Default outbound low-water mark for `ByteStreamTransport` (256 KiB).
pub const DEFAULT_STREAM_LOW_WATER: usize = 256 << 10;

/// Encodes a single message with its 4-byte big-endian length prefix.
pub fn encode_length_prefixed(
    msg: &[u8],
    max_message: Option<usize>,
) -> Result<Bytes, FramingError> {
    if let Some(limit) = max_message {
        if msg.len() > limit {
            return Err(FramingError::MessageTooLarge {
                len: msg.len(),
                max_message: limit,
            });
        }
    }
    if msg.len() > u32::MAX as usize {
        return Err(FramingError::MessageTooLarge {
            len: msg.len(),
            max_message: u32::MAX as usize,
        });
    }
    let mut out = BytesMut::with_capacity(LENGTH_PREFIX_BYTES + msg.len());
    out.put_u32(msg.len() as u32);
    out.extend_from_slice(msg);
    Ok(out.freeze())
}

/// Incremental decoder for `[u32be length][body]` byte-stream frames.
#[derive(Debug)]
pub struct ByteStreamFramer {
    max_message: usize,
    buf: BytesMut,
    expected_len: Option<usize>,
}

impl ByteStreamFramer {
    pub fn new(max_message: usize) -> Result<Self, FramingError> {
        if max_message < MIN_MAX_MESSAGE {
            return Err(FramingError::InvalidMaxMessage(max_message));
        }
        Ok(Self {
            max_message,
            buf: BytesMut::new(),
            expected_len: None,
        })
    }

    pub fn max_message(&self) -> usize {
        self.max_message
    }

    /// Feeds incoming bytes and invokes `on_frame` for each complete decoded message.
    pub fn push<F>(&mut self, chunk: &[u8], mut on_frame: F) -> Result<(), FramingError>
    where
        F: FnMut(Bytes),
    {
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }
        loop {
            let needed = match self.expected_len {
                Some(n) => n,
                None => {
                    if self.buf.len() < LENGTH_PREFIX_BYTES {
                        return Ok(());
                    }
                    let size =
                        u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]])
                            as usize;
                    if size > self.max_message {
                        return Err(FramingError::FrameTooLarge {
                            len: size,
                            max_message: self.max_message,
                        });
                    }
                    self.buf.advance(LENGTH_PREFIX_BYTES);
                    self.expected_len = Some(size);
                    size
                }
            };
            if self.buf.len() < needed {
                return Ok(());
            }
            let body = self.buf.split_to(needed).freeze();
            self.expected_len = None;
            on_frame(body);
        }
    }
}

/// Outcome of streaming `DIAL_RELAY_MAGIC` detection on the opening bytes of a socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelayDetectOutcome {
    /// Need more bytes before deciding (current prefix matches `DIAL_RELAY_MAGIC`).
    NeedMore,
    /// Decided: `relayed == true` means `DIAL_RELAY_MAGIC` matched and was stripped;
    /// `initial_bytes` holds all remaining bytes to pass into `ByteStreamFramer`.
    Decided { relayed: bool, initial_bytes: Bytes },
}

/// Incremental prefix detector for `DIAL_RELAY_MAGIC`.
#[derive(Debug, Default)]
pub struct RelayDetector {
    buf: BytesMut,
    decided: bool,
}

impl RelayDetector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds bytes from the socket and returns `NeedMore` or `Decided`.
    pub fn push(&mut self, chunk: &[u8]) -> RelayDetectOutcome {
        if self.decided {
            return RelayDetectOutcome::Decided {
                relayed: false,
                initial_bytes: Bytes::copy_from_slice(chunk),
            };
        }
        self.buf.extend_from_slice(chunk);
        let check_len = self.buf.len().min(DIAL_RELAY_MAGIC.len());
        if self.buf[..check_len] != DIAL_RELAY_MAGIC[..check_len] {
            self.decided = true;
            let initial_bytes = self.buf.split().freeze();
            return RelayDetectOutcome::Decided {
                relayed: false,
                initial_bytes,
            };
        }
        if self.buf.len() >= DIAL_RELAY_MAGIC.len() {
            self.decided = true;
            self.buf.advance(DIAL_RELAY_MAGIC.len());
            let initial_bytes = self.buf.split().freeze();
            return RelayDetectOutcome::Decided {
                relayed: true,
                initial_bytes,
            };
        }
        RelayDetectOutcome::NeedMore
    }
}

/// Reads from an `AsyncRead` until `DIAL_RELAY_MAGIC` is either confirmed and
/// stripped or ruled out, preserving all non-magic bytes.
pub async fn detect_relay_prefix<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<(bool, Bytes)> {
    let mut detector = RelayDetector::new();
    let mut tmp = [0u8; 64];
    loop {
        let n = reader.read(&mut tmp).await?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "EOF while detecting relay preamble",
            ));
        }
        if let RelayDetectOutcome::Decided {
            relayed,
            initial_bytes,
        } = detector.push(&tmp[..n])
        {
            return Ok((relayed, initial_bytes));
        }
    }
}

/// Options for wrapping a byte stream as an L0 hublink transport.
#[derive(Debug, Clone)]
pub struct ByteStreamOptions {
    pub kind: TransportKind,
    pub max_message: usize,
    pub initial_bytes: Bytes,
    pub high_water_mark: usize,
    pub low_water_mark: usize,
}

impl ByteStreamOptions {
    pub fn new(kind: TransportKind) -> Self {
        Self {
            kind,
            max_message: MIN_MAX_MESSAGE,
            initial_bytes: Bytes::new(),
            high_water_mark: DEFAULT_STREAM_HIGH_WATER,
            low_water_mark: DEFAULT_STREAM_LOW_WATER,
        }
    }
}

enum WriterCmd {
    Frame(Bytes),
    Close,
}

/// Observable close state shared by a `ByteStreamTransport`'s sender, reader
/// task, and writer task so external adapters can wait for close regardless of
/// which side (peer EOF, framing error, write error, or session close) fired it.
#[derive(Clone)]
pub struct ByteStreamCloseHandle {
    closed: Arc<AtomicBool>,
    close_reason: Arc<Mutex<Option<String>>>,
    close_notify: Arc<Notify>,
}

impl ByteStreamCloseHandle {
    pub fn close_reason(&self) -> Option<String> {
        self.close_reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub async fn wait_closed(&self) -> String {
        loop {
            let notified = self.close_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.closed.load(Ordering::Acquire) {
                return self.close_reason().unwrap_or_else(|| "closed".to_string());
            }
            notified.await;
        }
    }
}

struct ByteStreamSender {
    kind: TransportKind,
    max_message: usize,
    high_water_mark: usize,
    low_water_mark: usize,
    writer_tx: mpsc::UnboundedSender<WriterCmd>,
    event_tx: mpsc::UnboundedSender<L0Event>,
    closed: Arc<AtomicBool>,
    close_reason: Arc<Mutex<Option<String>>>,
    close_notify: Arc<Notify>,
    queued_bytes: Arc<AtomicUsize>,
    paused: Arc<AtomicBool>,
}

impl L0Sender for ByteStreamSender {
    fn kind(&self) -> &TransportKind {
        &self.kind
    }

    fn max_message(&self) -> usize {
        self.max_message
    }

    fn is_single_pipe(&self) -> bool {
        true
    }

    fn try_send(&self, _lane: LaneClass, msg: Bytes) -> SendOutcome {
        if self.closed.load(Ordering::Acquire) {
            return SendOutcome::Closed;
        }
        let Ok(framed) = encode_length_prefixed(&msg, Some(self.max_message)) else {
            self.close("message_too_large");
            return SendOutcome::Closed;
        };
        let len = framed.len();
        let after = self.queued_bytes.fetch_add(len, Ordering::AcqRel) + len;
        if self.writer_tx.send(WriterCmd::Frame(framed)).is_err() {
            self.close("closed");
            return SendOutcome::Closed;
        }
        if after >= self.high_water_mark {
            self.paused.store(true, Ordering::Release);
            if self.queued_bytes.load(Ordering::Acquire) <= self.low_water_mark
                && self.paused.swap(false, Ordering::AcqRel)
            {
                return SendOutcome::Sent;
            }
            return SendOutcome::Backpressured;
        }
        SendOutcome::Sent
    }

    fn close(&self, reason: &str) {
        let r = if reason.is_empty() {
            "closed".to_string()
        } else {
            reason.to_string()
        };
        {
            let mut guard = self.close_reason.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(r.clone());
            }
        }
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.close_notify.notify_waiters();
        let _ = self.writer_tx.send(WriterCmd::Close);
        let _ = self.event_tx.send(L0Event::Closed { reason: r });
    }
}

/// Wraps an async `(AsyncRead, AsyncWrite)` pair as a single-pipe L0 `L0Transport`
/// with `[u32be len][body]` framing and bounded write backpressure.
pub fn spawn_byte_stream_transport<R, W>(
    reader: R,
    writer: W,
    opts: ByteStreamOptions,
) -> Result<L0Transport, FramingError>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    spawn_byte_stream_transport_watched(reader, writer, opts).map(|(l0, _)| l0)
}

/// Like [`spawn_byte_stream_transport`], also returning a [`ByteStreamCloseHandle`]
/// that resolves whenever any path (reader EOF/error, writer error, or `L0Sender::close`)
/// closes the underlying transport.
pub fn spawn_byte_stream_transport_watched<R, W>(
    mut reader: R,
    mut writer: W,
    opts: ByteStreamOptions,
) -> Result<(L0Transport, ByteStreamCloseHandle), FramingError>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let mut framer = ByteStreamFramer::new(opts.max_message)?;
    let (event_tx, event_rx) = mpsc::unbounded_channel();
    let (writer_tx, mut writer_rx) = mpsc::unbounded_channel();
    let closed = Arc::new(AtomicBool::new(false));
    let close_reason = Arc::new(Mutex::new(None));
    let close_notify = Arc::new(Notify::new());
    let queued_bytes = Arc::new(AtomicUsize::new(0));
    let paused = Arc::new(AtomicBool::new(false));

    let close_handle = ByteStreamCloseHandle {
        closed: closed.clone(),
        close_reason: close_reason.clone(),
        close_notify: close_notify.clone(),
    };

    let sender = Arc::new(ByteStreamSender {
        kind: opts.kind,
        max_message: opts.max_message,
        high_water_mark: opts.high_water_mark.max(1),
        low_water_mark: opts.low_water_mark,
        writer_tx: writer_tx.clone(),
        event_tx: event_tx.clone(),
        closed: closed.clone(),
        close_reason,
        close_notify: close_notify.clone(),
        queued_bytes: queued_bytes.clone(),
        paused: paused.clone(),
    });

    // Reader task
    let r_sender = sender.clone();
    let r_event_tx = event_tx.clone();
    let r_closed = closed.clone();
    let r_close_notify = close_notify.clone();
    let initial = opts.initial_bytes;
    tokio::spawn(async move {
        if !initial.is_empty() {
            if let Err(err) = framer.push(&initial, |msg| {
                let _ = r_event_tx.send(L0Event::Message {
                    lane: LaneClass::Control,
                    payload: msg,
                });
            }) {
                r_sender.close(&err.to_string());
                return;
            }
        }
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let close_notified = r_close_notify.notified();
            tokio::pin!(close_notified);
            close_notified.as_mut().enable();
            if r_closed.load(Ordering::Acquire) {
                break;
            }
            let read_res = tokio::select! {
                biased;
                _ = &mut close_notified => break,
                res = reader.read(&mut buf) => res,
            };
            match read_res {
                Ok(0) => {
                    r_sender.close("eof");
                    break;
                }
                Ok(n) => {
                    if let Err(err) = framer.push(&buf[..n], |msg| {
                        let _ = r_event_tx.send(L0Event::Message {
                            lane: LaneClass::Control,
                            payload: msg,
                        });
                    }) {
                        r_sender.close(&err.to_string());
                        break;
                    }
                }
                Err(err) => {
                    r_sender.close(&err.to_string());
                    break;
                }
            }
        }
    });

    // Writer task
    let w_sender = sender.clone();
    let w_event_tx = event_tx;
    let w_queued = queued_bytes;
    let w_paused = paused;
    let w_closed = closed;
    let w_close_notify = close_notify;
    let low_water = opts.low_water_mark;
    tokio::spawn(async move {
        while let Some(cmd) = writer_rx.recv().await {
            match cmd {
                WriterCmd::Frame(framed) => {
                    let len = framed.len();
                    let close_notified = w_close_notify.notified();
                    tokio::pin!(close_notified);
                    close_notified.as_mut().enable();
                    // Allow already-queued frames (e.g. HelloReject) to write when
                    // the underlying writer has space, but never deadlock on a
                    // stalled peer once close() has been requested.
                    let write_res = if w_closed.load(Ordering::Acquire) {
                        tokio::select! {
                            biased;
                            res = writer.write_all(&framed) => Some(res),
                            _ = tokio::task::yield_now() => None,
                        }
                    } else {
                        tokio::select! {
                            res = writer.write_all(&framed) => Some(res),
                            _ = &mut close_notified => None,
                        }
                    };
                    match write_res {
                        Some(Ok(())) => {}
                        Some(Err(err)) => {
                            w_sender.close(&err.to_string());
                            break;
                        }
                        None => {
                            let _ = writer.shutdown().await;
                            break;
                        }
                    }
                    // Batch-flush if no more frames are immediately queued.
                    if writer_rx.is_empty() {
                        let flush_close = w_close_notify.notified();
                        tokio::pin!(flush_close);
                        flush_close.as_mut().enable();
                        let flush_res = if w_closed.load(Ordering::Acquire) {
                            tokio::select! {
                                biased;
                                res = writer.flush() => Some(res),
                                _ = tokio::task::yield_now() => None,
                            }
                        } else {
                            tokio::select! {
                                res = writer.flush() => Some(res),
                                _ = &mut flush_close => None,
                            }
                        };
                        match flush_res {
                            Some(Ok(())) => {}
                            Some(Err(err)) => {
                                w_sender.close(&err.to_string());
                                break;
                            }
                            None => {
                                let _ = writer.shutdown().await;
                                break;
                            }
                        }
                    }
                    let prev = w_queued.fetch_sub(len, Ordering::AcqRel);
                    let remaining = prev.saturating_sub(len);
                    if remaining <= low_water && w_paused.swap(false, Ordering::AcqRel) {
                        let _ = w_event_tx.send(L0Event::Drain {
                            lane: LaneClass::Control,
                        });
                    }
                }
                WriterCmd::Close => {
                    let _ = writer.shutdown().await;
                    break;
                }
            }
        }
    });

    Ok((
        L0Transport {
            sender,
            events: event_rx,
        },
        close_handle,
    ))
}
