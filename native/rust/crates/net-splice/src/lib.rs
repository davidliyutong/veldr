//! Strictly scoped bidirectional raw byte splicer for authorized point-to-point
//! raw byte relays ONLY (for example, authenticated port forwards after device
//! authorization, plugin policy check, audit logging, and target dial, or
//! authorized raw bulk file streams).
//!
//! This crate MUST NEVER bypass Hub control-plane orchestration such as
//! `/api/v1/term` fan-out, method allowlists, hidden-terminal revocation,
//! per-viewer credit accounting, focus tracking, or vault credential staging.

pub mod duplex;
pub mod loopback;

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

pub use duplex::{
    cancel_duplex, end_duplex_local, end_duplex_remote, CancelResult, Direction, DuplexEndOutcome,
    DuplexEndState, DuplexEndTracker, HalfCloseResult, SpliceCancelReason,
};

/// Default bounded copy chunk size (32 KiB, matching `hublink/forward.ts`).
pub const DEFAULT_CHUNK_BYTES: usize = 32 * 1024;

/// Read only at idle expiry or completion. No per-chunk notifications.
#[derive(Clone, Debug)]
pub struct Activity {
    start: std::time::Instant,
    last: std::sync::Arc<AtomicU64>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            start: std::time::Instant::now(),
            last: Default::default(),
        }
    }
}

impl Activity {
    fn elapsed(&self) -> u64 {
        self.start.elapsed().as_millis() as u64
    }
    pub fn idle_ms(&self) -> u64 {
        self.elapsed()
            .saturating_sub(self.last.load(Ordering::Relaxed))
    }
    fn touch(&self) {
        self.last.fetch_max(self.elapsed(), Ordering::Relaxed);
    }
}

/// Configuration for a bidirectional raw byte splice.
#[derive(Debug, Clone)]
pub struct SpliceConfig {
    /// Maximum bytes read/written per pump iteration (defaults to 32 KiB).
    pub chunk_size: usize,
    pub activity: Option<Activity>,
    /// Cancellation token whose firing immediately aborts both relay directions.
    pub cancel: CancellationToken,
    /// Optional timeout (ms) after one direction reaches clean EOF before
    /// aborting a wedged peer direction (`None` or `Some(0)` disables).
    pub half_close_timeout_ms: Option<u32>,
}

impl Default for SpliceConfig {
    fn default() -> Self {
        Self {
            chunk_size: DEFAULT_CHUNK_BYTES,
            activity: None,
            cancel: CancellationToken::new(),
            half_close_timeout_ms: None,
        }
    }
}

impl SpliceConfig {
    pub fn with_cancel(cancel: CancellationToken) -> Self {
        Self {
            cancel,
            ..Self::default()
        }
    }

    pub fn with_chunk_size(mut self, chunk_size: usize) -> Self {
        self.chunk_size = chunk_size.max(1);
        self
    }

    pub fn with_half_close_timeout_ms(mut self, timeout_ms: Option<u32>) -> Self {
        self.half_close_timeout_ms = timeout_ms.filter(|&ms| ms > 0);
        self
    }

    fn effective_chunk_size(&self) -> usize {
        self.chunk_size.max(1)
    }
}

/// Byte and chunk counters recorded across both relay directions.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SpliceMetrics {
    pub a_to_b_bytes: u64,
    pub b_to_a_bytes: u64,
    pub a_to_b_chunks: u64,
    pub b_to_a_chunks: u64,
}

/// Final report returned once a bidirectional splice finishes or aborts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpliceReport {
    pub outcome: DuplexEndOutcome,
    pub state: DuplexEndState,
    pub metrics: SpliceMetrics,
}

/// Splices two bidirectional streams (`A <-> B`) until both directions reach
/// clean EOF or an error / cancellation aborts the relay.
pub async fn splice<A, B>(a: A, b: B, config: SpliceConfig) -> SpliceReport
where
    A: AsyncRead + AsyncWrite + Unpin,
    B: AsyncRead + AsyncWrite + Unpin,
{
    let (a_read, a_write) = tokio::io::split(a);
    let (b_read, b_write) = tokio::io::split(b);
    splice_split(a_read, a_write, b_read, b_write, config).await
}

/// Splices already-split read/write halves (`a_read -> b_write` and
/// `b_read -> a_write`) with independent half-close propagation.
pub async fn splice_split<AR, AW, BR, BW>(
    a_read: AR,
    a_write: AW,
    b_read: BR,
    b_write: BW,
    config: SpliceConfig,
) -> SpliceReport
where
    AR: AsyncRead + Unpin,
    AW: AsyncWrite + Unpin,
    BR: AsyncRead + Unpin,
    BW: AsyncWrite + Unpin,
{
    splice_with_reset(a_read, a_write, b_read, b_write, config, |_| {}, |_| {}).await
}

/// Splices already-split read/write halves and invokes `reset_a` / `reset_b`
/// exactly once if and only if the relay terminates abnormally (error or
/// cancellation) so peers receive a reset instead of hanging.
///
/// Neither reset hook is invoked when both directions complete cleanly via FIN.
pub async fn splice_with_reset<AR, AW, BR, BW, FA, FB>(
    a_read: AR,
    a_write: AW,
    b_read: BR,
    b_write: BW,
    config: SpliceConfig,
    reset_a: FA,
    reset_b: FB,
) -> SpliceReport
where
    AR: AsyncRead + Unpin,
    AW: AsyncWrite + Unpin,
    BR: AsyncRead + Unpin,
    BW: AsyncWrite + Unpin,
    FA: FnOnce(&SpliceCancelReason),
    FB: FnOnce(&SpliceCancelReason),
{
    let chunk_size = config.effective_chunk_size();
    let tracker = DuplexEndTracker::new();
    let abort = config.cancel.child_token();

    let a_to_b_bytes = AtomicU64::new(0);
    let b_to_a_bytes = AtomicU64::new(0);
    let a_to_b_chunks = AtomicU64::new(0);
    let b_to_a_chunks = AtomicU64::new(0);

    if abort.is_cancelled() {
        let reason = SpliceCancelReason::TokenCancelled;
        tracker.cancel(reason.clone());
        drop((a_read, a_write, b_read, b_write));
        reset_a(&reason);
        reset_b(&reason);
        return SpliceReport {
            outcome: DuplexEndOutcome::Cancelled(reason),
            state: tracker.state(),
            metrics: SpliceMetrics::default(),
        };
    }

    let half_close_timeout = config.half_close_timeout_ms.filter(|&ms| ms > 0);
    let half_close_notify = Notify::new();
    let pumps_done = CancellationToken::new();

    let pump_ab = pump_direction(
        Direction::AToB,
        a_read,
        b_write,
        chunk_size,
        &tracker,
        &abort,
        &half_close_notify,
        config.activity.as_ref(),
        &a_to_b_bytes,
        &a_to_b_chunks,
    );
    let pump_ba = pump_direction(
        Direction::BToA,
        b_read,
        a_write,
        chunk_size,
        &tracker,
        &abort,
        &half_close_notify,
        config.activity.as_ref(),
        &b_to_a_bytes,
        &b_to_a_chunks,
    );

    let pumps = async {
        let ((), ()) = tokio::join!(pump_ab, pump_ba);
        pumps_done.cancel();
    };

    let half_close_guard = async {
        let Some(timeout_ms) = half_close_timeout else {
            return;
        };
        tokio::select! {
            biased;
            _ = pumps_done.cancelled() => return,
            _ = abort.cancelled() => return,
            _ = half_close_notify.notified() => {}
        }
        if tracker.is_finished() {
            return;
        }
        tokio::select! {
            biased;
            _ = pumps_done.cancelled() => {}
            _ = abort.cancelled() => {}
            _ = tokio::time::sleep(Duration::from_millis(u64::from(timeout_ms))) => {
                if tracker.cancel(SpliceCancelReason::HalfCloseTimeout { timeout_ms }) {
                    abort.cancel();
                }
            }
        }
    };

    let ((), ()) = tokio::join!(pumps, half_close_guard);

    // Ensure both stream halves are already dropped before invoking reset hooks.
    let state = tracker.state();
    let outcome = match &state {
        DuplexEndState::Closed => DuplexEndOutcome::Closed,
        DuplexEndState::Cancelled(reason) => {
            reset_a(reason);
            reset_b(reason);
            DuplexEndOutcome::Cancelled(reason.clone())
        }
        // Both pumps always transition their direction or cancel the tracker.
        DuplexEndState::Open | DuplexEndState::LocalEnded | DuplexEndState::RemoteEnded => {
            let reason = SpliceCancelReason::TokenCancelled;
            tracker.cancel(reason.clone());
            reset_a(&reason);
            reset_b(&reason);
            DuplexEndOutcome::Cancelled(reason)
        }
    };

    SpliceReport {
        outcome,
        state: tracker.state(),
        metrics: SpliceMetrics {
            a_to_b_bytes: a_to_b_bytes.load(Ordering::Relaxed),
            b_to_a_bytes: b_to_a_bytes.load(Ordering::Relaxed),
            a_to_b_chunks: a_to_b_chunks.load(Ordering::Relaxed),
            b_to_a_chunks: b_to_a_chunks.load(Ordering::Relaxed),
        },
    }
}

#[allow(clippy::too_many_arguments)]
async fn pump_direction<R, W>(
    direction: Direction,
    mut reader: R,
    mut writer: W,
    chunk_size: usize,
    tracker: &DuplexEndTracker,
    abort: &CancellationToken,
    half_close_notify: &Notify,
    activity: Option<&Activity>,
    bytes_counter: &AtomicU64,
    chunks_counter: &AtomicU64,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; chunk_size];

    loop {
        let read_res = tokio::select! {
            biased;
            _ = abort.cancelled() => {
                tracker.cancel(SpliceCancelReason::TokenCancelled);
                return;
            }
            res = reader.read(&mut buf) => res,
        };

        let n = match read_res {
            Ok(0) => {
                // Arm the optional half-close watchdog as soon as one side hits
                // EOF so a wedged writer.shutdown() or peer direction is bounded.
                half_close_notify.notify_one();
                // Clean EOF on reader: propagate FIN to writer independently of sibling direction.
                let shutdown_res = tokio::select! {
                    biased;
                    _ = abort.cancelled() => {
                        tracker.cancel(SpliceCancelReason::TokenCancelled);
                        return;
                    }
                    res = writer.shutdown() => res,
                };
                if let Err(err) = shutdown_res {
                    tracker.cancel(SpliceCancelReason::ShutdownError {
                        direction,
                        kind: err.kind(),
                        message: err.to_string(),
                    });
                    abort.cancel();
                    return;
                }
                match direction {
                    Direction::AToB => {
                        tracker.end_local();
                    }
                    Direction::BToA => {
                        tracker.end_remote();
                    }
                }
                return;
            }
            Ok(n) => n,
            Err(err) => {
                tracker.cancel(SpliceCancelReason::ReadError {
                    direction,
                    kind: err.kind(),
                    message: err.to_string(),
                });
                abort.cancel();
                return;
            }
        };

        // Write bounded chunk with incremental progress accounting and immediate cancellation.
        let mut off = 0usize;
        while off < n {
            let write_res = tokio::select! {
                biased;
                _ = abort.cancelled() => {
                    tracker.cancel(SpliceCancelReason::TokenCancelled);
                    return;
                }
                res = writer.write(&buf[off..n]) => res,
            };
            match write_res {
                Ok(0) => {
                    tracker.cancel(SpliceCancelReason::WriteError {
                        direction,
                        kind: std::io::ErrorKind::WriteZero,
                        message: "write zero byte into splice target".to_string(),
                    });
                    abort.cancel();
                    return;
                }
                Ok(written) => {
                    off += written;
                    bytes_counter.fetch_add(written as u64, Ordering::Relaxed);
                    if let Some(activity) = activity {
                        activity.touch();
                    }
                }
                Err(err) => {
                    tracker.cancel(SpliceCancelReason::WriteError {
                        direction,
                        kind: err.kind(),
                        message: err.to_string(),
                    });
                    abort.cancel();
                    return;
                }
            }
        }
        chunks_counter.fetch_add(1, Ordering::Relaxed);

        let flush_res = tokio::select! {
            biased;
            _ = abort.cancelled() => {
                tracker.cancel(SpliceCancelReason::TokenCancelled);
                return;
            }
            res = writer.flush() => res,
        };
        if let Err(err) = flush_res {
            tracker.cancel(SpliceCancelReason::WriteError {
                direction,
                kind: err.kind(),
                message: err.to_string(),
            });
            abort.cancel();
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::{Arc, Mutex};
    use std::task::{Context, Poll};
    use std::time::Duration;
    use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};

    #[test]
    fn duplex_state_transitions_local_and_remote_first() {
        for local_first in [true, false] {
            let tracker = DuplexEndTracker::new();
            assert_eq!(tracker.state(), DuplexEndState::Open);
            assert!(!tracker.is_finished());
            assert!(!tracker.is_local_ended());
            assert!(!tracker.is_remote_ended());

            if local_first {
                assert_eq!(tracker.end_local(), (true, false));
                assert_eq!(tracker.end_local(), (false, false));
                assert_eq!(tracker.state(), DuplexEndState::LocalEnded);
                assert!(tracker.is_local_ended());
                assert!(!tracker.is_remote_ended());
                assert!(!tracker.is_finished());

                assert_eq!(tracker.end_remote(), (true, true));
            } else {
                assert_eq!(tracker.end_remote(), (true, false));
                assert_eq!(tracker.end_remote(), (false, false));
                assert_eq!(tracker.state(), DuplexEndState::RemoteEnded);
                assert!(!tracker.is_local_ended());
                assert!(tracker.is_remote_ended());
                assert!(!tracker.is_finished());

                assert_eq!(tracker.end_local(), (true, true));
            }

            assert_eq!(tracker.state(), DuplexEndState::Closed);
            assert!(tracker.is_finished());
            assert!(tracker.is_local_ended());
            assert!(tracker.is_remote_ended());
            assert_eq!(tracker.outcome(), Some(DuplexEndOutcome::Closed));

            // Subsequent EOFs and cancels after Closed are ignored.
            assert_eq!(tracker.end_local(), (false, false));
            assert_eq!(tracker.end_remote(), (false, false));
            assert!(!tracker.cancel(SpliceCancelReason::TokenCancelled));
        }
    }

    #[test]
    fn duplex_cancel_from_any_active_state_is_idempotent() {
        for phase in ["open", "local", "remote"] {
            let tracker = DuplexEndTracker::new();
            if phase == "local" {
                tracker.end_local();
            } else if phase == "remote" {
                tracker.end_remote();
            }
            assert!(tracker.cancel(SpliceCancelReason::TokenCancelled));
            assert!(tracker.is_finished());
            assert!(!tracker.is_local_ended());
            assert!(!tracker.is_remote_ended());
            assert_eq!(
                tracker.outcome(),
                Some(DuplexEndOutcome::Cancelled(
                    SpliceCancelReason::TokenCancelled
                ))
            );
            assert!(!tracker.cancel(SpliceCancelReason::TokenCancelled));
            assert_eq!(tracker.end_local(), (false, false));
            assert_eq!(tracker.end_remote(), (false, false));
        }
    }

    #[tokio::test]
    async fn bidirectional_data_and_metrics() {
        let (peer_a, splice_a) = tokio::io::duplex(64 * 1024);
        let (peer_b, splice_b) = tokio::io::duplex(64 * 1024);

        let a_payload: Vec<u8> = (0..(100 * 1024)).map(|i| (i % 251) as u8).collect();
        let b_payload: Vec<u8> = (0..(80 * 1024)).map(|i| ((i * 7) % 251) as u8).collect();

        let splice_task = tokio::spawn(splice(splice_a, splice_b, SpliceConfig::default()));

        let a_send = a_payload.clone();
        let b_send = b_payload.clone();

        let (mut a_r, mut a_w) = tokio::io::split(peer_a);
        let (mut b_r, mut b_w) = tokio::io::split(peer_b);

        let write_a = tokio::spawn(async move {
            a_w.write_all(&a_send).await.unwrap();
            a_w.shutdown().await.unwrap();
        });
        let write_b = tokio::spawn(async move {
            b_w.write_all(&b_send).await.unwrap();
            b_w.shutdown().await.unwrap();
        });
        let read_a = tokio::spawn(async move {
            let mut out = Vec::new();
            a_r.read_to_end(&mut out).await.unwrap();
            out
        });
        let read_b = tokio::spawn(async move {
            let mut out = Vec::new();
            b_r.read_to_end(&mut out).await.unwrap();
            out
        });

        write_a.await.unwrap();
        write_b.await.unwrap();
        let got_at_a = read_a.await.unwrap();
        let got_at_b = read_b.await.unwrap();
        let report = splice_task.await.unwrap();

        assert_eq!(got_at_b, a_payload);
        assert_eq!(got_at_a, b_payload);
        assert_eq!(report.outcome, DuplexEndOutcome::Closed);
        assert_eq!(report.state, DuplexEndState::Closed);
        assert_eq!(report.metrics.a_to_b_bytes, a_payload.len() as u64);
        assert_eq!(report.metrics.b_to_a_bytes, b_payload.len() as u64);
        assert!(report.metrics.a_to_b_chunks >= 4); // 100 KiB / 32 KiB
        assert!(report.metrics.b_to_a_chunks >= 3); // 80 KiB / 32 KiB
    }

    #[tokio::test]
    async fn independent_half_close_both_directions() {
        // Case 1: A half-closes first (GET request + FIN), B still sends full response.
        {
            let (mut peer_a, splice_a) = tokio::io::duplex(16 * 1024);
            let (mut peer_b, splice_b) = tokio::io::duplex(16 * 1024);

            let reset_a_called = Arc::new(AtomicBool::new(false));
            let reset_b_called = Arc::new(AtomicBool::new(false));
            let ra = reset_a_called.clone();
            let rb = reset_b_called.clone();

            let (a_r, a_w) = tokio::io::split(splice_a);
            let (b_r, b_w) = tokio::io::split(splice_b);
            let splice_task = tokio::spawn(async move {
                splice_with_reset(
                    a_r,
                    a_w,
                    b_r,
                    b_w,
                    SpliceConfig::default(),
                    move |_| ra.store(true, Ordering::SeqCst),
                    move |_| rb.store(true, Ordering::SeqCst),
                )
                .await
            });

            peer_a.write_all(b"GET / HTTP/1.1").await.unwrap();
            peer_a.shutdown().await.unwrap();

            let mut req = Vec::new();
            peer_b.read_to_end(&mut req).await.unwrap();
            assert_eq!(req, b"GET / HTTP/1.1");
            assert!(!splice_task.is_finished());

            // B sends response AFTER A's write half closed cleanly.
            peer_b.write_all(b"HTTP/1.1 200 OK").await.unwrap();
            peer_b.shutdown().await.unwrap();

            let mut resp = Vec::new();
            peer_a.read_to_end(&mut resp).await.unwrap();
            assert_eq!(resp, b"HTTP/1.1 200 OK");

            let report = splice_task.await.unwrap();
            assert_eq!(report.outcome, DuplexEndOutcome::Closed);
            assert!(!reset_a_called.load(Ordering::SeqCst));
            assert!(!reset_b_called.load(Ordering::SeqCst));
        }

        // Case 2: B half-closes first (banner + FIN), A still uploads trailing payload.
        {
            let (mut peer_a, splice_a) = tokio::io::duplex(16 * 1024);
            let (mut peer_b, splice_b) = tokio::io::duplex(16 * 1024);

            let splice_task = tokio::spawn(splice(splice_a, splice_b, SpliceConfig::default()));

            peer_b.write_all(b"ready").await.unwrap();
            peer_b.shutdown().await.unwrap();

            let mut banner = Vec::new();
            peer_a.read_to_end(&mut banner).await.unwrap();
            assert_eq!(banner, b"ready");
            assert!(!splice_task.is_finished());

            peer_a.write_all(b"trailing-upload").await.unwrap();
            peer_a.shutdown().await.unwrap();

            let mut upload = Vec::new();
            peer_b.read_to_end(&mut upload).await.unwrap();
            assert_eq!(upload, b"trailing-upload");

            let report = splice_task.await.unwrap();
            assert_eq!(report.outcome, DuplexEndOutcome::Closed);
            assert_eq!(report.metrics.a_to_b_bytes, 15);
            assert_eq!(report.metrics.b_to_a_bytes, 5);
        }
    }

    /// Writer that records every chunk size passed to `poll_write`.
    struct ChunkRecordingWriter {
        sizes: Arc<Mutex<Vec<usize>>>,
    }

    impl AsyncWrite for ChunkRecordingWriter {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            self.sizes.lock().unwrap().push(buf.len());
            Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn enforces_32kib_bounded_chunking() {
        let (mut peer_a, splice_a) = tokio::io::duplex(256 * 1024);
        let sizes = Arc::new(Mutex::new(Vec::new()));
        let writer = ChunkRecordingWriter {
            sizes: sizes.clone(),
        };
        let empty_b_read = tokio::io::empty();
        let (a_read, a_write) = tokio::io::split(splice_a);

        let splice_task = tokio::spawn(splice_split(
            a_read,
            a_write,
            empty_b_read,
            writer,
            SpliceConfig::default(),
        ));

        peer_a.write_all(&vec![0x55; 80 * 1024]).await.unwrap();
        peer_a.shutdown().await.unwrap();

        let report = splice_task.await.unwrap();
        assert_eq!(report.outcome, DuplexEndOutcome::Closed);
        assert_eq!(report.metrics.a_to_b_bytes, 80 * 1024);

        let recorded = sizes.lock().unwrap();
        assert!(!recorded.is_empty());
        assert!(recorded.iter().all(|&sz| sz <= DEFAULT_CHUNK_BYTES));
        assert_eq!(recorded.iter().sum::<usize>(), 80 * 1024);
    }

    #[tokio::test]
    async fn immediate_cancel_mid_flood_propagates_reset() {
        // Tiny buffer on B so A->B blocks quickly under flood.
        let (mut peer_a, splice_a) = tokio::io::duplex(4 * 1024);
        let (_peer_b, splice_b) = tokio::io::duplex(1024);

        let cancel = CancellationToken::new();
        let reset_a = Arc::new(AtomicUsize::new(0));
        let reset_b = Arc::new(AtomicUsize::new(0));
        let ra = reset_a.clone();
        let rb = reset_b.clone();

        let (a_r, a_w) = tokio::io::split(splice_a);
        let (b_r, b_w) = tokio::io::split(splice_b);
        let cfg = SpliceConfig::with_cancel(cancel.clone());
        let splice_task = tokio::spawn(async move {
            splice_with_reset(
                a_r,
                a_w,
                b_r,
                b_w,
                cfg,
                move |_| {
                    ra.fetch_add(1, Ordering::SeqCst);
                },
                move |_| {
                    rb.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
        });

        // Flood A->B while nobody reads peer_b, stalling B's write side.
        let flood = tokio::spawn(async move {
            let chunk = vec![0xaa; 32 * 1024];
            loop {
                if peer_a.write_all(&chunk).await.is_err() {
                    break;
                }
            }
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        cancel.cancel();

        let report = tokio::time::timeout(Duration::from_secs(2), splice_task)
            .await
            .expect("splice did not abort immediately on cancel")
            .unwrap();
        assert_eq!(
            report.outcome,
            DuplexEndOutcome::Cancelled(SpliceCancelReason::TokenCancelled)
        );
        assert_eq!(reset_a.load(Ordering::SeqCst), 1);
        assert_eq!(reset_b.load(Ordering::SeqCst), 1);
        assert!(report.metrics.a_to_b_bytes > 0);
        let _ = tokio::time::timeout(Duration::from_secs(2), flood).await;
    }

    #[tokio::test]
    async fn slow_consumer_backpressure_does_not_deadlock_reverse_direction() {
        // Tiny 2 KiB duplex buffers force backpressure in A->B while B->A flows freely.
        let (peer_a, splice_a) = tokio::io::duplex(2 * 1024);
        let (peer_b, splice_b) = tokio::io::duplex(2 * 1024);

        let splice_task = tokio::spawn(splice(splice_a, splice_b, SpliceConfig::default()));

        let (mut a_r, mut a_w) = tokio::io::split(peer_a);
        let (mut b_r, mut b_w) = tokio::io::split(peer_b);

        // Start flooding A->B (64 KiB >> 2 KiB buffer) before peer_b reads anything.
        let a_payload = vec![0x11; 64 * 1024];
        let a_send = a_payload.clone();
        let flood_ab = tokio::spawn(async move {
            a_w.write_all(&a_send).await.unwrap();
            a_w.shutdown().await.unwrap();
        });

        // Give A->B time to saturate and block on backpressure.
        tokio::time::sleep(Duration::from_millis(25)).await;

        // While A->B is completely backpressured, B->A must flow freely without deadlocking!
        let b_payload = b"reverse-direction-works-under-backpressure".to_vec();
        let b_send = b_payload.clone();
        let send_ba = tokio::spawn(async move {
            b_w.write_all(&b_send).await.unwrap();
            b_w.shutdown().await.unwrap();
        });

        let mut got_a = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), a_r.read_to_end(&mut got_a))
            .await
            .expect("reverse direction deadlocked while forward direction was backpressured")
            .unwrap();
        assert_eq!(got_a, b_payload);
        send_ba.await.unwrap();

        // Now drain peer_b slowly in small reads.
        let mut got_b = Vec::new();
        let mut tmp = [0u8; 512];
        loop {
            let n = b_r.read(&mut tmp).await.unwrap();
            if n == 0 {
                break;
            }
            got_b.extend_from_slice(&tmp[..n]);
        }
        assert_eq!(got_b, a_payload);
        flood_ab.await.unwrap();

        let report = tokio::time::timeout(Duration::from_secs(2), splice_task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(report.outcome, DuplexEndOutcome::Closed);
        assert_eq!(report.metrics.a_to_b_bytes, a_payload.len() as u64);
        assert_eq!(report.metrics.b_to_a_bytes, b_payload.len() as u64);
    }

    struct FailingReader;

    impl AsyncRead for FailingReader {
        fn poll_read(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::Error::new(io::ErrorKind::BrokenPipe, "boom")))
        }
    }

    #[tokio::test]
    async fn io_error_cancels_sibling_and_invokes_reset_hooks() {
        let (_peer_b, splice_b) = tokio::io::duplex(4 * 1024);
        let (b_read, b_write) = tokio::io::split(splice_b);
        let reset_a = Arc::new(AtomicUsize::new(0));
        let reset_b = Arc::new(AtomicUsize::new(0));
        let ra = reset_a.clone();
        let rb = reset_b.clone();

        let report = tokio::time::timeout(
            Duration::from_secs(2),
            splice_with_reset(
                FailingReader,
                tokio::io::sink(),
                b_read,
                b_write,
                SpliceConfig::default(),
                move |_| {
                    ra.fetch_add(1, Ordering::SeqCst);
                },
                move |_| {
                    rb.fetch_add(1, Ordering::SeqCst);
                },
            ),
        )
        .await
        .expect("sibling did not wake on read error");

        assert!(matches!(
            report.outcome,
            DuplexEndOutcome::Cancelled(SpliceCancelReason::ReadError {
                direction: Direction::AToB,
                kind: io::ErrorKind::BrokenPipe,
                ..
            })
        ));
        assert_eq!(reset_a.load(Ordering::SeqCst), 1);
        assert_eq!(reset_b.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn half_close_timeout_aborts_wedged_peer_in_either_direction() {
        for a_closes_first in [true, false] {
            let (mut peer_a, splice_a) = tokio::io::duplex(4 * 1024);
            let (mut peer_b, splice_b) = tokio::io::duplex(4 * 1024);

            let reset_a = Arc::new(AtomicUsize::new(0));
            let reset_b = Arc::new(AtomicUsize::new(0));
            let ra = reset_a.clone();
            let rb = reset_b.clone();

            let (a_r, a_w) = tokio::io::split(splice_a);
            let (b_r, b_w) = tokio::io::split(splice_b);
            let cfg = SpliceConfig::default().with_half_close_timeout_ms(Some(50));

            let task = tokio::spawn(async move {
                splice_with_reset(
                    a_r,
                    a_w,
                    b_r,
                    b_w,
                    cfg,
                    move |_| {
                        ra.fetch_add(1, Ordering::SeqCst);
                    },
                    move |_| {
                        rb.fetch_add(1, Ordering::SeqCst);
                    },
                )
                .await
            });

            if a_closes_first {
                peer_a.write_all(b"half").await.unwrap();
                peer_a.shutdown().await.unwrap();
                let mut got = Vec::new();
                peer_b.read_to_end(&mut got).await.unwrap();
                assert_eq!(got, b"half");
            } else {
                peer_b.write_all(b"half").await.unwrap();
                peer_b.shutdown().await.unwrap();
                let mut got = Vec::new();
                peer_a.read_to_end(&mut got).await.unwrap();
                assert_eq!(got, b"half");
            }

            let report = tokio::time::timeout(Duration::from_secs(2), task)
                .await
                .expect("wedged half-closed splice did not time out")
                .unwrap();
            assert_eq!(
                report.outcome,
                DuplexEndOutcome::Cancelled(SpliceCancelReason::HalfCloseTimeout {
                    timeout_ms: 50
                })
            );
            assert_eq!(reset_a.load(Ordering::SeqCst), 1);
            assert_eq!(reset_b.load(Ordering::SeqCst), 1);
        }
    }

    #[tokio::test]
    async fn clean_close_before_half_close_timeout_does_not_wait_or_reset() {
        let (mut peer_a, splice_a) = tokio::io::duplex(4 * 1024);
        let (mut peer_b, splice_b) = tokio::io::duplex(4 * 1024);

        let reset_a = Arc::new(AtomicUsize::new(0));
        let reset_b = Arc::new(AtomicUsize::new(0));
        let ra = reset_a.clone();
        let rb = reset_b.clone();

        let (a_r, a_w) = tokio::io::split(splice_a);
        let (b_r, b_w) = tokio::io::split(splice_b);
        let cfg = SpliceConfig::default().with_half_close_timeout_ms(Some(60_000));

        let task = tokio::spawn(async move {
            splice_with_reset(
                a_r,
                a_w,
                b_r,
                b_w,
                cfg,
                move |_| {
                    ra.fetch_add(1, Ordering::SeqCst);
                },
                move |_| {
                    rb.fetch_add(1, Ordering::SeqCst);
                },
            )
            .await
        });

        peer_a.write_all(b"req").await.unwrap();
        peer_a.shutdown().await.unwrap();
        let mut req = Vec::new();
        peer_b.read_to_end(&mut req).await.unwrap();
        assert_eq!(req, b"req");

        peer_b.write_all(b"resp").await.unwrap();
        peer_b.shutdown().await.unwrap();
        let mut resp = Vec::new();
        peer_a.read_to_end(&mut resp).await.unwrap();
        assert_eq!(resp, b"resp");

        let report = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("splice waited for half-close timeout after clean close")
            .unwrap();
        assert_eq!(report.outcome, DuplexEndOutcome::Closed);
        assert_eq!(reset_a.load(Ordering::SeqCst), 0);
        assert_eq!(reset_b.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn external_cancel_preempts_half_close_timeout() {
        let (mut peer_a, splice_a) = tokio::io::duplex(4 * 1024);
        let (mut peer_b, splice_b) = tokio::io::duplex(4 * 1024);
        let cancel = CancellationToken::new();
        let cfg =
            SpliceConfig::with_cancel(cancel.clone()).with_half_close_timeout_ms(Some(60_000));
        let task = tokio::spawn(splice(splice_a, splice_b, cfg));

        peer_a.shutdown().await.unwrap();
        let mut got = Vec::new();
        peer_b.read_to_end(&mut got).await.unwrap();
        cancel.cancel();

        let report = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("cancel did not preempt half-close timeout")
            .unwrap();
        assert_eq!(
            report.outcome,
            DuplexEndOutcome::Cancelled(SpliceCancelReason::TokenCancelled)
        );
    }
}
