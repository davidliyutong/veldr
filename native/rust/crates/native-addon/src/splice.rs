use std::collections::HashMap;
use std::future::Future;
use std::io::Cursor;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
#[cfg(unix)]
use std::time::Duration;

use napi::bindgen_prelude::{spawn, Uint8Array};
use napi::Result;
use napi_derive::napi;
use net_splice::{
    splice_with_reset, DuplexEndOutcome, SpliceCancelReason, SpliceConfig, DEFAULT_CHUNK_BYTES,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::error::coded_error;

const STREAM_SCRATCH_INIT: usize = 4 * 1024;
const STREAM_SCRATCH_SHRINK_THRESHOLD: usize = 1024;
const STREAM_SCRATCH_SHRINK_STREAK: u8 = 8;

static STREAM_READ_COUNT: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_TOTAL_BYTES: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_LE_256B: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_LE_4KB: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_LE_16KB: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_LE_64KB: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_GT_64KB: AtomicU64 = AtomicU64::new(0);
static STREAM_READ_WASTED_CAP_BYTES: AtomicU64 = AtomicU64::new(0);

#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct NativeStreamReadStats {
    pub read_count: f64,
    pub total_bytes: f64,
    #[napi(js_name = "le256B")]
    pub le_256b: f64,
    #[napi(js_name = "le4KB")]
    pub le_4kb: f64,
    #[napi(js_name = "le16KB")]
    pub le_16kb: f64,
    #[napi(js_name = "le64KB")]
    pub le_64kb: f64,
    #[napi(js_name = "gt64KB")]
    pub gt_64kb: f64,
    pub wasted_cap_bytes: f64,
}

fn record_stream_read(n: usize, scratch_cap: usize) {
    STREAM_READ_COUNT.fetch_add(1, Ordering::Relaxed);
    STREAM_READ_TOTAL_BYTES.fetch_add(n as u64, Ordering::Relaxed);
    STREAM_READ_WASTED_CAP_BYTES.fetch_add(scratch_cap.saturating_sub(n) as u64, Ordering::Relaxed);
    if n <= 256 {
        STREAM_READ_LE_256B.fetch_add(1, Ordering::Relaxed);
    } else if n <= 4 * 1024 {
        STREAM_READ_LE_4KB.fetch_add(1, Ordering::Relaxed);
    } else if n <= 16 * 1024 {
        STREAM_READ_LE_16KB.fetch_add(1, Ordering::Relaxed);
    } else if n <= 64 * 1024 {
        STREAM_READ_LE_64KB.fetch_add(1, Ordering::Relaxed);
    } else {
        STREAM_READ_GT_64KB.fetch_add(1, Ordering::Relaxed);
    }
}

/// Returns cumulative per-addon QUIC/Yamux stream read-size distribution and
/// scratch-capacity waste counters for quantitative profiling.
#[napi]
pub fn stream_read_stats() -> NativeStreamReadStats {
    NativeStreamReadStats {
        read_count: STREAM_READ_COUNT.load(Ordering::Relaxed) as f64,
        total_bytes: STREAM_READ_TOTAL_BYTES.load(Ordering::Relaxed) as f64,
        le_256b: STREAM_READ_LE_256B.load(Ordering::Relaxed) as f64,
        le_4kb: STREAM_READ_LE_4KB.load(Ordering::Relaxed) as f64,
        le_16kb: STREAM_READ_LE_16KB.load(Ordering::Relaxed) as f64,
        le_64kb: STREAM_READ_LE_64KB.load(Ordering::Relaxed) as f64,
        gt_64kb: STREAM_READ_GT_64KB.load(Ordering::Relaxed) as f64,
        wasted_cap_bytes: STREAM_READ_WASTED_CAP_BYTES.load(Ordering::Relaxed) as f64,
    }
}

/// Resets cumulative per-addon QUIC/Yamux stream read-size diagnostic counters.
#[napi]
pub fn reset_stream_read_stats() {
    STREAM_READ_COUNT.store(0, Ordering::Relaxed);
    STREAM_READ_TOTAL_BYTES.store(0, Ordering::Relaxed);
    STREAM_READ_LE_256B.store(0, Ordering::Relaxed);
    STREAM_READ_LE_4KB.store(0, Ordering::Relaxed);
    STREAM_READ_LE_16KB.store(0, Ordering::Relaxed);
    STREAM_READ_LE_64KB.store(0, Ordering::Relaxed);
    STREAM_READ_GT_64KB.store(0, Ordering::Relaxed);
    STREAM_READ_WASTED_CAP_BYTES.store(0, Ordering::Relaxed);
}

pub(crate) struct SpliceEndpoint {
    pub reader: Box<dyn AsyncRead + Send + Unpin>,
    pub writer: Box<dyn AsyncWrite + Send + Unpin>,
    pub reset: Box<dyn FnOnce(&SpliceCancelReason) + Send>,
}

/// Receive side of a stream that JS still owns. `Eof` stays apart from `Closed`
/// because the native read sees the peer's FIN before JS does: a handoff in
/// between must still relay what was read, the FIN and the other direction.
///
/// Each open stream owns a private adaptive `scratch` buffer (never shared
/// across streams) so interactive reads avoid 64 KiB zero-fills while bulk
/// reads ramp up smoothly and JS receives exact-sized `Buffer` allocations
/// with zero slab pinning. `scratch` is freed automatically on EOF, close, or
/// splice handoff.
pub(crate) enum RecvSide<R> {
    Open {
        stream: R,
        scratch: Vec<u8>,
        target: usize,
        small_streak: u8,
    },
    Eof,
    Closed,
}

impl<R> RecvSide<R> {
    pub(crate) fn open(stream: R) -> Self {
        Self::Open {
            stream,
            scratch: Vec::new(),
            target: 0,
            small_streak: 0,
        }
    }

    /// Ends the receive side, returning the stream when it was still open.
    pub(crate) fn close(&mut self) -> Option<R> {
        match std::mem::replace(self, Self::Closed) {
            Self::Open { stream, .. } => Some(stream),
            Self::Eof | Self::Closed => None,
        }
    }

    /// Moves the receive side into a splice as `unread` followed by the rest of
    /// the stream; `None` when it was reset or already taken.
    pub(crate) fn take_reader<W>(
        &mut self,
        unread: Vec<u8>,
        wrap: impl FnOnce(R) -> W,
    ) -> Option<Box<dyn AsyncRead + Send + Unpin>>
    where
        W: AsyncRead + Send + Unpin + 'static,
    {
        let unread = Cursor::new(unread);
        match std::mem::replace(self, Self::Closed) {
            Self::Open { stream, .. } => Some(Box::new(unread.chain(wrap(stream)))),
            Self::Eof => Some(Box::new(unread)),
            Self::Closed => None,
        }
    }

    /// Lazily initializes and returns the stream together with the active slice
    /// of its per-stream scratch buffer for a read of at most `cap` bytes.
    pub(crate) fn prepare_read(&mut self, cap: usize) -> Option<(&mut R, &mut [u8])> {
        let Self::Open {
            stream,
            scratch,
            target,
            ..
        } = self
        else {
            return None;
        };
        if *target == 0 {
            *target = cap.min(STREAM_SCRATCH_INIT);
        }
        let read_len = (*target).min(cap);
        if scratch.len() < read_len {
            scratch.resize(read_len, 0);
        }
        Some((stream, &mut scratch[..read_len]))
    }

    /// Records diagnostics, hands `&scratch[..n]` to `take` (for exact-sized
    /// copy out), and adapts the scratch target/capacity for subsequent reads.
    pub(crate) fn complete_read<T>(
        &mut self,
        n: usize,
        cap: usize,
        read_len: usize,
        take: impl FnOnce(&[u8]) -> T,
    ) -> T {
        let Self::Open {
            scratch,
            target,
            small_streak,
            ..
        } = self
        else {
            return take(&[]);
        };
        let scratch_cap = scratch.capacity();
        record_stream_read(n, scratch_cap);
        let out = take(&scratch[..n]);
        if n >= read_len.saturating_mul(3) / 4 && *target < cap {
            *target = (*target).saturating_mul(2).min(cap);
            *small_streak = 0;
        } else if n < STREAM_SCRATCH_SHRINK_THRESHOLD {
            if scratch_cap > STREAM_SCRATCH_INIT || *target > STREAM_SCRATCH_INIT {
                *small_streak = small_streak.saturating_add(1);
                if *small_streak >= STREAM_SCRATCH_SHRINK_STREAK {
                    scratch.truncate(STREAM_SCRATCH_INIT);
                    scratch.shrink_to(STREAM_SCRATCH_INIT);
                    *target = (*target).min(STREAM_SCRATCH_INIT);
                    *small_streak = 0;
                }
            } else {
                *small_streak = 0;
            }
        } else {
            *small_streak = 0;
        }
        out
    }
}

pub(crate) type SpliceTaker =
    Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = Result<SpliceEndpoint>> + Send>> + Send>;

static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);
static REGISTRY: OnceLock<Mutex<HashMap<u32, SpliceTaker>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<u32, SpliceTaker>> {
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn register_splice_handle(taker: SpliceTaker) -> u32 {
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let id = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
        if id == 0 {
            continue;
        }
        if let std::collections::hash_map::Entry::Vacant(e) = map.entry(id) {
            e.insert(taker);
            return id;
        }
    }
}

pub(crate) fn unregister_splice_handle(id: u32) -> bool {
    if id == 0 {
        return false;
    }
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(&id).is_some()
}

fn take_splice_handle(id: u32) -> Option<SpliceTaker> {
    if id == 0 {
        return None;
    }
    let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
    map.remove(&id)
}

#[napi(object)]
pub struct NativeSpliceReport {
    pub outcome: String,
    pub reason: Option<String>,
    pub a_to_b_bytes: f64,
    pub b_to_a_bytes: f64,
    pub a_to_b_chunks: f64,
    pub b_to_a_chunks: f64,
}

#[napi]
pub struct NativeSpliceSession {
    activity: net_splice::Activity,
    cancel: CancellationToken,
    report_rx: tokio::sync::Mutex<Option<oneshot::Receiver<Result<NativeSpliceReport>>>>,
}

#[napi]
impl NativeSpliceSession {
    #[napi]
    pub fn idle_ms(&self) -> f64 {
        self.activity.idle_ms() as f64
    }

    /// Immediately cancels both directions of the active native byte splice.
    #[napi]
    pub fn cancel(&self) {
        self.cancel.cancel();
    }

    /// Resolves once both relay directions reach clean FIN or abort on error/cancel.
    #[napi]
    pub async fn wait(&self) -> Result<NativeSpliceReport> {
        let rx = {
            let mut guard = self.report_rx.lock().await;
            guard
                .take()
                .ok_or_else(|| coded_error("already_awaited", "splice wait() already called"))?
        };
        rx.await
            .map_err(|_| coded_error("splice_aborted", "splice task exited unexpectedly"))?
    }
}

#[cfg(unix)]
fn unix_connect_err_code(err: &std::io::Error) -> &'static str {
    match err.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
        std::io::ErrorKind::PermissionDenied => "EACCES",
        std::io::ErrorKind::TimedOut => "ETIMEDOUT",
        std::io::ErrorKind::ConnectionReset => "ECONNRESET",
        std::io::ErrorKind::ConnectionAborted => "ECONNABORTED",
        std::io::ErrorKind::BrokenPipe => "EPIPE",
        std::io::ErrorKind::InvalidInput => "EINVAL",
        _ => "EIO",
    }
}

/// Registered socket waiting to be consumed by `spliceStreams`.
/// Calling `close()` (or dropping before splice claims it) immediately
/// unregisters the handle and closes the OS file descriptor.
#[napi]
pub struct NativeSocketHandle {
    handle: AtomicU32,
}

impl Drop for NativeSocketHandle {
    fn drop(&mut self) {
        let id = self.handle.swap(0, Ordering::AcqRel);
        if id != 0 {
            unregister_splice_handle(id);
        }
    }
}

#[napi]
impl NativeSocketHandle {
    #[napi(getter)]
    pub fn handle(&self) -> u32 {
        self.handle.load(Ordering::Acquire)
    }

    /// Unregisters the handle and immediately closes the socket if
    /// `spliceStreams` has not already consumed it.
    #[napi]
    pub fn close(&self) {
        let id = self.handle.swap(0, Ordering::AcqRel);
        if id != 0 {
            unregister_splice_handle(id);
        }
    }
}

/// Connects to a local Unix domain socket and registers it in the native splice
/// registry for machine-side raw byte tunneling (`Op.HCAPI` / `Op.DialUnix`).
#[cfg(unix)]
#[napi]
pub async fn unix_connect_splice_handle(
    path: String,
    timeout_ms: Option<u32>,
) -> Result<NativeSocketHandle> {
    let connect_fut = tokio::net::UnixStream::connect(&path);
    let stream = match timeout_ms.unwrap_or(5_000) {
        0 => connect_fut
            .await
            .map_err(|e| coded_error(unix_connect_err_code(&e), format!("socket {path}: {e}")))?,
        ms => match tokio::time::timeout(Duration::from_millis(u64::from(ms)), connect_fut).await {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                return Err(coded_error(
                    unix_connect_err_code(&e),
                    format!("socket {path}: {e}"),
                ));
            }
            Err(_) => {
                return Err(coded_error("timeout", format!("socket {path}: no answer")));
            }
        },
    };

    Ok(NativeSocketHandle::register(stream.into_split()))
}

impl NativeSocketHandle {
    pub(crate) fn register<R, W>((read_half, write_half): (R, W)) -> Self
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        let handle = register_splice_handle(Box::new(move || {
            Box::pin(async move {
                Ok(SpliceEndpoint {
                    reader: Box::new(read_half),
                    writer: Box::new(write_half),
                    reset: Box::new(|_| {}),
                })
            })
        }));
        Self {
            handle: AtomicU32::new(handle),
        }
    }
}

/// Strictly scoped authorized point-to-point raw byte splicer (`net-splice`).
/// Takes ownership of two registered native stream handles (e.g. a hublink bulk
/// forward stream and an authenticated machine QUIC/Yamux target stream, or a
/// machine-side Unix socket and QUIC/Yamux stream) and pumps bounded chunks
/// directly in Rust memory with independent half-close, optional half-close
/// timeout, and immediate cancellation support.
#[napi]
pub fn splice_streams(
    handle_a: u32,
    handle_b: u32,
    initial_b_to_a: Option<Uint8Array>,
    chunk_size: Option<u32>,
    half_close_timeout_ms: Option<u32>,
) -> Result<NativeSpliceSession> {
    if handle_a == handle_b {
        return Err(coded_error(
            "invalid_handle",
            "cannot splice a stream handle with itself",
        ));
    }
    let taker_a = take_splice_handle(handle_a).ok_or_else(|| {
        coded_error(
            "invalid_handle",
            format!("unknown splice handle {handle_a}"),
        )
    })?;
    let Some(taker_b) = take_splice_handle(handle_b) else {
        // Put handle_a back so caller can still close/fallback cleanly.
        let mut map = registry().lock().unwrap_or_else(|e| e.into_inner());
        map.insert(handle_a, taker_a);
        return Err(coded_error(
            "invalid_handle",
            format!("unknown splice handle {handle_b}"),
        ));
    };

    let prefix_b: Vec<u8> = initial_b_to_a
        .map(|b| b.as_ref().to_vec())
        .unwrap_or_default();
    let chunk = chunk_size
        .map(|c| (c as usize).clamp(1, 1 << 20))
        .unwrap_or(DEFAULT_CHUNK_BYTES);
    let cancel = CancellationToken::new();
    let cancel_bg = cancel.clone();
    let activity = net_splice::Activity::default();
    let meter = activity.clone();
    let (tx, rx) = oneshot::channel();

    spawn(async move {
        let res = async move {
            // Await both takers without short-circuiting so that if either fails
            // (or cancel fires concurrently), the sibling endpoint is always dropped
            // and reset cleanly instead of leaking open.
            let (res_a, res_b) = tokio::join!(taker_a(), taker_b());
            let (ep_a, ep_b) = match (res_a, res_b) {
                (Ok(a), Ok(b)) if !cancel_bg.is_cancelled() => (a, b),
                (a_opt, b_opt) => {
                    let mut first_err: Option<napi::Error> = None;
                    match a_opt {
                        Ok(ep) => {
                            let SpliceEndpoint {
                                reader,
                                writer,
                                reset,
                            } = ep;
                            drop(reader);
                            drop(writer);
                            reset(&SpliceCancelReason::TokenCancelled);
                        }
                        Err(e) => first_err = Some(e),
                    }
                    match b_opt {
                        Ok(ep) => {
                            let SpliceEndpoint {
                                reader,
                                writer,
                                reset,
                            } = ep;
                            drop(reader);
                            drop(writer);
                            reset(&SpliceCancelReason::TokenCancelled);
                        }
                        Err(e) => {
                            if first_err.is_none() {
                                first_err = Some(e);
                            }
                        }
                    }
                    if let Some(err) = first_err {
                        return Err(err);
                    }
                    return Ok(NativeSpliceReport {
                        outcome: "cancelled".to_string(),
                        reason: Some(SpliceCancelReason::TokenCancelled.to_string()),
                        a_to_b_bytes: 0.0,
                        b_to_a_bytes: 0.0,
                        a_to_b_chunks: 0.0,
                        b_to_a_chunks: 0.0,
                    });
                }
            };

            let reader_b: Box<dyn AsyncRead + Send + Unpin> = if prefix_b.is_empty() {
                ep_b.reader
            } else {
                Box::new(Cursor::new(prefix_b).chain(ep_b.reader))
            };

            let mut cfg = SpliceConfig::with_cancel(cancel_bg)
                .with_chunk_size(chunk)
                .with_half_close_timeout_ms(half_close_timeout_ms);
            cfg.activity = Some(meter);
            let report = splice_with_reset(
                ep_a.reader,
                ep_a.writer,
                reader_b,
                ep_b.writer,
                cfg,
                ep_a.reset,
                ep_b.reset,
            )
            .await;

            let (outcome, reason) = match report.outcome {
                DuplexEndOutcome::Closed => ("closed".to_string(), None),
                DuplexEndOutcome::Cancelled(r) => ("cancelled".to_string(), Some(r.to_string())),
            };

            Ok(NativeSpliceReport {
                outcome,
                reason,
                a_to_b_bytes: report.metrics.a_to_b_bytes as f64,
                b_to_a_bytes: report.metrics.b_to_a_bytes as f64,
                a_to_b_chunks: report.metrics.a_to_b_chunks as f64,
                b_to_a_chunks: report.metrics.b_to_a_chunks as f64,
            })
        }
        .await;
        let _ = tx.send(res);
    });

    Ok(NativeSpliceSession {
        activity,
        cancel,
        report_rx: tokio::sync::Mutex::new(Some(rx)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recv_side_adaptive_scratch_grows_shrinks_and_frees() {
        let mut side = RecvSide::open(());

        // Lazy init starts at 4 KiB (capped by `cap`).
        let (_, buf) = side.prepare_read(65_536).expect("open");
        assert_eq!(buf.len(), 4096);
        buf[..3072].fill(0xab);
        let out = side.complete_read(3072, 65_536, 4096, |b| b.to_vec());
        assert_eq!(out.len(), 3072);
        assert_eq!(out.capacity(), 3072);

        // Ramp up 8 KiB -> 16 KiB -> 32 KiB -> 64 KiB on >=75% reads.
        for expected in [8192usize, 16384, 32768, 65536] {
            let (_, buf) = side.prepare_read(65_536).expect("open");
            assert_eq!(buf.len(), expected);
            let n = expected;
            let got = side.complete_read(n, 65_536, expected, |b| b.len());
            assert_eq!(got, n);
        }

        // 7 small reads (< 1024 B) do not shrink yet; 1 medium read resets streak.
        for _ in 0..7 {
            let (_, buf) = side.prepare_read(65_536).expect("open");
            assert_eq!(buf.len(), 65_536);
            side.complete_read(128, 65_536, 65_536, |_| ());
        }
        {
            let (_, buf) = side.prepare_read(65_536).expect("open");
            assert_eq!(buf.len(), 65_536);
            side.complete_read(1024, 65_536, 65_536, |_| ());
        }

        // 8 consecutive small reads shrink scratch back to 4 KiB.
        for step in 0..8 {
            let (_, buf) = side.prepare_read(65_536).expect("open");
            assert_eq!(buf.len(), 65_536, "step {step} before shrink");
            side.complete_read(64, 65_536, 65_536, |_| ());
        }
        let (_, buf) = side.prepare_read(65_536).expect("open");
        assert_eq!(buf.len(), 4096);
        if let RecvSide::Open { scratch, .. } = &side {
            assert_eq!(scratch.capacity(), 4096);
        } else {
            panic!("expected RecvSide::Open");
        }

        // Small initial `cap` (< 4 KiB) initializes to `cap`.
        let mut small = RecvSide::open(());
        let (_, buf) = small.prepare_read(512).expect("open");
        assert_eq!(buf.len(), 512);
        small.complete_read(512, 512, 512, |_| ());
        assert!(small.close().is_some());
        assert!(small.prepare_read(512).is_none());
    }

    #[test]
    fn stream_read_stats_buckets_and_reset() {
        reset_stream_read_stats();
        record_stream_read(100, 4096);
        record_stream_read(4096, 4096);
        record_stream_read(12_000, 16_384);
        record_stream_read(65_536, 65_536);
        record_stream_read(100_000, 131_072);

        let st = stream_read_stats();
        assert_eq!(st.read_count, 5.0);
        assert_eq!(
            st.total_bytes,
            (100 + 4096 + 12_000 + 65_536 + 100_000) as f64
        );
        assert_eq!(st.le_256b, 1.0);
        assert_eq!(st.le_4kb, 1.0);
        assert_eq!(st.le_16kb, 1.0);
        assert_eq!(st.le_64kb, 1.0);
        assert_eq!(st.gt_64kb, 1.0);
        assert_eq!(
            st.wasted_cap_bytes,
            ((4096 - 100) + (16_384 - 12_000) + (131_072 - 100_000)) as f64
        );

        reset_stream_read_stats();
        let zero = stream_read_stats();
        assert_eq!(zero.read_count, 0.0);
        assert_eq!(zero.total_bytes, 0.0);
        assert_eq!(zero.wasted_cap_bytes, 0.0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_connect_splice_handle_errors_and_cleanup() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::UnixListener;

        let missing = format!("/tmp/ns-missing-{}.sock", std::process::id());
        let err = unix_connect_splice_handle(missing, Some(1000))
            .await
            .err()
            .expect("missing socket must fail");
        assert!(
            err.reason.contains("ENOENT"),
            "expected ENOENT in error: {}",
            err.reason
        );

        let sock_path = format!("/tmp/ns-test-{}.sock", std::process::id());
        let _ = std::fs::remove_file(&sock_path);
        let listener = UnixListener::bind(&sock_path).expect("bind unix");

        // Close before splice must unregister handle and close the socket cleanly.
        let (conn_res, accept_res) = tokio::join!(
            unix_connect_splice_handle(sock_path.clone(), Some(2000)),
            listener.accept()
        );
        let h1 = conn_res.expect("connect");
        let (mut peer1, _) = accept_res.expect("accept");
        let raw_id = h1.handle();
        assert!(raw_id > 0);
        h1.close();
        assert_eq!(h1.handle(), 0);
        assert!(!unregister_splice_handle(raw_id));
        let mut buf = [0u8; 16];
        let n = peer1.read(&mut buf).await.expect("read eof");
        assert_eq!(n, 0);

        // Active splice over a connected Unix handle relays both ways cleanly.
        let accept_echo = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.expect("accept echo");
            let mut req = Vec::new();
            s.read_to_end(&mut req).await.expect("read req");
            assert_eq!(req, b"pre-read+stream");
            s.write_all(b"unix-reply").await.expect("write reply");
            s.shutdown().await.expect("shutdown");
        });

        let h2 = unix_connect_splice_handle(sock_path.clone(), Some(2000))
            .await
            .expect("connect 2");
        let taker = take_splice_handle(h2.handle()).expect("registered");
        let ep = taker().await.expect("take unix endpoint");

        let (mut peer, duplex_end) = tokio::io::duplex(4096);
        let (d_r, d_w) = tokio::io::split(duplex_end);
        let prefix = Cursor::new(b"pre-read+".to_vec()).chain(d_r);
        let splice_task = tokio::spawn(splice_with_reset(
            ep.reader,
            ep.writer,
            prefix,
            d_w,
            SpliceConfig::default().with_half_close_timeout_ms(Some(5_000)),
            ep.reset,
            |_| {},
        ));

        peer.write_all(b"stream").await.expect("write stream");
        peer.shutdown().await.expect("shutdown peer");
        let mut reply = Vec::new();
        peer.read_to_end(&mut reply).await.expect("read reply");
        assert_eq!(reply, b"unix-reply");

        let report = splice_task.await.expect("splice join");
        assert_eq!(report.outcome, DuplexEndOutcome::Closed);
        accept_echo.await.expect("echo task");
        let _ = std::fs::remove_file(&sock_path);
    }
}
