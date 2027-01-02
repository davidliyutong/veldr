//! Cancellation and thread accounting of work that may outlive its answer.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::watch;

/// Cancels the work started with it, and tells when the threads of that work
/// ended: a walk answers at its deadline while a call on a dead mount still
/// holds its thread, which its caller keeps counting.
#[derive(Debug, Clone)]
pub struct WorkToken {
    cancelled: Arc<AtomicBool>,
    /// Its receivers are the running threads.
    running: watch::Sender<()>,
}

/// Counts a thread as running until dropped.
pub(crate) struct Running(#[allow(dead_code)] watch::Receiver<()>);

impl Default for WorkToken {
    fn default() -> Self {
        Self {
            cancelled: Arc::default(),
            running: watch::Sender::new(()),
        }
    }
}

impl WorkToken {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancelled)
    }

    pub(crate) fn running(&self) -> Running {
        Running(self.running.subscribe())
    }

    /// Resolves once no thread of the work started so far runs.
    pub async fn idle(&self) {
        self.running.closed().await;
    }
}
