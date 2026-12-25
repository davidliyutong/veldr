use std::collections::HashMap;
use std::future::Future;
use std::io::Cursor;
use std::pin::Pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock};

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

pub(crate) struct SpliceEndpoint {
    pub reader: Box<dyn AsyncRead + Send + Unpin>,
    pub writer: Box<dyn AsyncWrite + Send + Unpin>,
    pub reset: Box<dyn FnOnce(&SpliceCancelReason) + Send>,
}

/// Receive side of a stream that JS still owns. `Eof` stays apart from `Closed`
/// because the native read sees the peer's FIN before JS does: a handoff in
/// between must still relay what was read, the FIN and the other direction.
pub(crate) enum RecvSide<R> {
    Open(R),
    Eof,
    Closed,
}

impl<R> RecvSide<R> {
    /// Ends the receive side, returning the stream when it was still open.
    pub(crate) fn close(&mut self) -> Option<R> {
        match std::mem::replace(self, Self::Closed) {
            Self::Open(recv) => Some(recv),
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
            Self::Open(recv) => Some(Box::new(unread.chain(wrap(recv)))),
            Self::Eof => Some(Box::new(unread)),
            Self::Closed => None,
        }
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
    cancel: CancellationToken,
    report_rx: tokio::sync::Mutex<Option<oneshot::Receiver<Result<NativeSpliceReport>>>>,
}

#[napi]
impl NativeSpliceSession {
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

/// Strictly scoped authorized point-to-point raw byte splicer (`net-splice`).
/// Takes ownership of two registered native stream handles (e.g. a hublink bulk
/// forward stream and an authenticated machine QUIC/Yamux target stream) and
/// pumps bounded chunks directly in Rust memory with independent half-close and
/// immediate cancellation support.
#[napi]
pub fn splice_streams(
    handle_a: u32,
    handle_b: u32,
    initial_b_to_a: Option<Uint8Array>,
    chunk_size: Option<u32>,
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

            let cfg = SpliceConfig::with_cancel(cancel_bg).with_chunk_size(chunk);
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
        cancel,
        report_rx: tokio::sync::Mutex::new(Some(rx)),
    })
}
