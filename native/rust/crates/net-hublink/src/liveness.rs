//! L1 liveness probing (`PING`/`PONG`) and periodic keepalive.
//!
//! Because every peer frame on an encrypted session is authenticated under the
//! Noise session keys, a PONG (or any inbound frame arriving during the probe
//! window) proves both peer liveness and possession of the session keys
//! (preventing replayed Noise message 1 attacks from replacing a phone session).

use std::time::Duration;

use tokio::sync::oneshot;

use crate::mux::Multiplexer;

/// Probes the peer once with an L1 PING: returns `true` when the peer answered
/// with PONG OR when authenticated frames arrived from the peer while waiting;
/// returns `false` when nothing arrived within `timeout` or the mux closed.
pub async fn probe_peer(mux: &Multiplexer, timeout: Duration) -> bool {
    if mux.is_closed() {
        return false;
    }
    let before = mux.stats().total_frames_recv();
    match mux.ping(&[], timeout).await {
        Ok(_) => true,
        Err(_) => !mux.is_closed() && mux.stats().total_frames_recv() != before,
    }
}

/// Configuration for periodic `keep_alive` probing.
#[derive(Debug, Clone, Copy)]
pub struct KeepAliveOptions {
    /// Delay between the end of one probe and the start of the next.
    pub interval: Duration,
    /// Maximum wait for each probe response.
    pub timeout: Duration,
    /// Consecutive unanswered probes before invoking `on_dead`.
    pub misses: u32,
}

/// Handle returned by [`keep_alive`]; dropping or calling [`KeepAliveHandle::stop`]
/// cancels the background probe task.
pub struct KeepAliveHandle {
    stop_tx: Option<oneshot::Sender<()>>,
}

impl KeepAliveHandle {
    pub fn stop(mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for KeepAliveHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.stop_tx.take() {
            let _ = tx.send(());
        }
    }
}

/// Spawns a periodic liveness probe loop calling `on_dead` once after `opts.misses`
/// consecutive failed probes (stopping automatically if the mux closes).
pub fn keep_alive<F>(mux: Multiplexer, opts: KeepAliveOptions, on_dead: F) -> KeepAliveHandle
where
    F: FnOnce() + Send + 'static,
{
    let (stop_tx, mut stop_rx) = oneshot::channel();
    let max_misses = opts.misses.max(1);

    tokio::spawn(async move {
        let mut missed = 0u32;
        let mut on_dead = Some(on_dead);
        loop {
            if mux.is_closed() {
                break;
            }
            tokio::select! {
                _ = &mut stop_rx => break,
                _ = tokio::time::sleep(opts.interval) => {}
            }
            if mux.is_closed() {
                break;
            }
            let alive = tokio::select! {
                _ = &mut stop_rx => break,
                res = probe_peer(&mux, opts.timeout) => res,
            };
            if mux.is_closed() {
                break;
            }
            if alive {
                missed = 0;
            } else {
                missed += 1;
                if missed >= max_misses {
                    if let Some(cb) = on_dead.take() {
                        cb();
                    }
                    break;
                }
            }
        }
    });

    KeepAliveHandle {
        stop_tx: Some(stop_tx),
    }
}
