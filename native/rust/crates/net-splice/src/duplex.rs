//! Authoritative bidirectional half-close and completion state tracker for
//! point-to-point raw byte relays.
//!
//! Mirrors `backend/shared/proto/hublink/duplex.ts`: mutually exclusive
//! lifecycle states are represented as a single enum transitioned only through
//! explicit functions so illegal combinations cannot be constructed.

use std::sync::Mutex;

/// Direction of a bidirectional relay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    /// From stream A's readable half to stream B's writable half.
    AToB,
    /// From stream B's readable half to stream A's writable half.
    BToA,
}

/// Reason a bidirectional splice terminated abnormally before both sides closed cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpliceCancelReason {
    /// The caller's cancellation token fired.
    TokenCancelled,
    /// Reading from a stream failed with an I/O error.
    ReadError {
        direction: Direction,
        kind: std::io::ErrorKind,
        message: String,
    },
    /// Writing or flushing to a stream failed with an I/O error.
    WriteError {
        direction: Direction,
        kind: std::io::ErrorKind,
        message: String,
    },
    /// Propagating half-close FIN (`shutdown`) failed with an I/O error.
    ShutdownError {
        direction: Direction,
        kind: std::io::ErrorKind,
        message: String,
    },
    /// One direction reached clean EOF and the peer direction did not finish
    /// within the configured half-close timeout.
    HalfCloseTimeout { timeout_ms: u32 },
}

impl std::fmt::Display for SpliceCancelReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TokenCancelled => f.write_str("cancelled"),
            Self::ReadError {
                direction, message, ..
            } => write!(f, "read error ({direction:?}): {message}"),
            Self::WriteError {
                direction, message, ..
            } => write!(f, "write error ({direction:?}): {message}"),
            Self::ShutdownError {
                direction, message, ..
            } => write!(f, "shutdown error ({direction:?}): {message}"),
            Self::HalfCloseTimeout { timeout_ms } => {
                write!(f, "half-close timeout after {timeout_ms}ms")
            }
        }
    }
}

/// Mutually exclusive lifecycle states of a bidirectional relay with
/// independent A->B (`Local`) and B->A (`Remote`) half-close.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DuplexEndState {
    /// Both A->B and B->A directions are active.
    Open,
    /// A->B reached EOF and half-closed B's write side; B->A is still active.
    LocalEnded,
    /// B->A reached EOF and half-closed A's write side; A->B is still active.
    RemoteEnded,
    /// Both directions reached EOF cleanly (no reset needed).
    Closed,
    /// Terminated abnormally or cancelled before both directions ended cleanly.
    Cancelled(SpliceCancelReason),
}

/// Terminal outcome of a bidirectional relay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DuplexEndOutcome {
    /// Clean bidirectional EOF and FIN propagation in both directions.
    Closed,
    /// Aborted due to cancellation or I/O error.
    Cancelled(SpliceCancelReason),
}

/// Result of attempting to transition one direction to EOF.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HalfCloseResult {
    pub state: DuplexEndState,
    /// True when this direction transitioned from open to ended for the first time.
    pub half_closed: bool,
    /// True when this transition completed both directions cleanly (`-> Closed`).
    pub completed: bool,
}

/// Result of attempting to cancel a bidirectional relay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CancelResult {
    pub state: DuplexEndState,
    /// True when the relay transitioned from an active state to `Cancelled`.
    pub cancelled: bool,
}

impl DuplexEndState {
    /// Returns true once the relay has reached either terminal state (`Closed` or `Cancelled`).
    pub fn is_finished(&self) -> bool {
        matches!(self, Self::Closed | Self::Cancelled(_))
    }

    /// Returns true when the A->B direction has ended cleanly.
    pub fn is_local_ended(&self) -> bool {
        matches!(self, Self::LocalEnded | Self::Closed)
    }

    /// Returns true when the B->A direction has ended cleanly.
    pub fn is_remote_ended(&self) -> bool {
        matches!(self, Self::RemoteEnded | Self::Closed)
    }
}

/// Transitions the A->B (`Local`) direction to EOF, completing the relay if
/// B->A (`Remote`) already ended cleanly.
pub fn end_duplex_local(state: DuplexEndState) -> HalfCloseResult {
    match state {
        DuplexEndState::Open => HalfCloseResult {
            state: DuplexEndState::LocalEnded,
            half_closed: true,
            completed: false,
        },
        DuplexEndState::RemoteEnded => HalfCloseResult {
            state: DuplexEndState::Closed,
            half_closed: true,
            completed: true,
        },
        other => HalfCloseResult {
            state: other,
            half_closed: false,
            completed: false,
        },
    }
}

/// Transitions the B->A (`Remote`) direction to EOF, completing the relay if
/// A->B (`Local`) already ended cleanly.
pub fn end_duplex_remote(state: DuplexEndState) -> HalfCloseResult {
    match state {
        DuplexEndState::Open => HalfCloseResult {
            state: DuplexEndState::RemoteEnded,
            half_closed: true,
            completed: false,
        },
        DuplexEndState::LocalEnded => HalfCloseResult {
            state: DuplexEndState::Closed,
            half_closed: true,
            completed: true,
        },
        other => HalfCloseResult {
            state: other,
            half_closed: false,
            completed: false,
        },
    }
}

/// Transitions any active state (`Open`, `LocalEnded`, `RemoteEnded`) to
/// `Cancelled` once. A relay already in `Closed` or `Cancelled` is unchanged.
pub fn cancel_duplex(state: DuplexEndState, reason: SpliceCancelReason) -> CancelResult {
    if state.is_finished() {
        return CancelResult {
            state,
            cancelled: false,
        };
    }
    CancelResult {
        state: DuplexEndState::Cancelled(reason),
        cancelled: true,
    }
}

/// Thread-safe coordinator over [`DuplexEndState`] ensuring each direction
/// half-closes at most once and terminal transitions occur at most once.
#[derive(Debug)]
pub struct DuplexEndTracker {
    state: Mutex<DuplexEndState>,
}

impl Default for DuplexEndTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl DuplexEndTracker {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DuplexEndState::Open),
        }
    }

    pub fn state(&self) -> DuplexEndState {
        self.state.lock().expect("duplex state poisoned").clone()
    }

    pub fn is_finished(&self) -> bool {
        self.state
            .lock()
            .expect("duplex state poisoned")
            .is_finished()
    }

    pub fn is_local_ended(&self) -> bool {
        self.state
            .lock()
            .expect("duplex state poisoned")
            .is_local_ended()
    }

    pub fn is_remote_ended(&self) -> bool {
        self.state
            .lock()
            .expect("duplex state poisoned")
            .is_remote_ended()
    }

    /// Marks A->B EOF once. Returns `(half_closed, completed)`.
    pub fn end_local(&self) -> (bool, bool) {
        let mut guard = self.state.lock().expect("duplex state poisoned");
        let current = std::mem::replace(&mut *guard, DuplexEndState::Open);
        let res = end_duplex_local(current);
        *guard = res.state;
        (res.half_closed, res.completed)
    }

    /// Marks B->A EOF once. Returns `(half_closed, completed)`.
    pub fn end_remote(&self) -> (bool, bool) {
        let mut guard = self.state.lock().expect("duplex state poisoned");
        let current = std::mem::replace(&mut *guard, DuplexEndState::Open);
        let res = end_duplex_remote(current);
        *guard = res.state;
        (res.half_closed, res.completed)
    }

    /// Cancels the relay once if still active. Returns true iff this call
    /// caused the transition to `Cancelled`.
    pub fn cancel(&self, reason: SpliceCancelReason) -> bool {
        let mut guard = self.state.lock().expect("duplex state poisoned");
        let current = std::mem::replace(&mut *guard, DuplexEndState::Open);
        let res = cancel_duplex(current, reason);
        *guard = res.state;
        res.cancelled
    }

    /// Returns the terminal outcome once finished.
    pub fn outcome(&self) -> Option<DuplexEndOutcome> {
        match self.state() {
            DuplexEndState::Closed => Some(DuplexEndOutcome::Closed),
            DuplexEndState::Cancelled(reason) => Some(DuplexEndOutcome::Cancelled(reason)),
            DuplexEndState::Open | DuplexEndState::LocalEnded | DuplexEndState::RemoteEnded => None,
        }
    }
}
