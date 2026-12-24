//! LEDBAT/AIMD 50ms queueing-delay congestion controller matching
//! `backend/shared/proto/yamux.ts`.
//!
//! Over an SSH stdio pipe, OpenSSH absorbs megabytes from its stdin before the
//! network carries any. Without sender-side delay control, a bulk transfer's
//! stream window would queue seconds ahead of interactive terminal keystrokes.
//!
//! This controller keeps unconfirmed in-flight bytes near a `50ms` queueing
//! delay target using up to 4 trailing `T_PING` probes behind data, a
//! 10x1-minute base-RTT history, slow-start -> AIMD budget updates, and a
//! single-frame bypass (`stream.unconfirmed < frame_size`) so small writes are
//! never delayed behind bulk streams.

use std::collections::VecDeque;

/// Minimum data frame payload size (4 KiB).
pub const MIN_FRAME: usize = 4 * 1024;

/// Maximum data frame payload size (32 KiB, matching OpenSSH max packet size).
pub const MAX_FRAME: usize = 32 * 1024;

/// Queueing delay target in milliseconds (RFC 6817 LEDBAT, tuned for terminal echo).
pub const TARGET_QUEUE_MS: f64 = 50.0;

/// Minimum unconfirmed byte budget (8 KiB = 2 * MIN_FRAME).
pub const MIN_BUDGET: f64 = (2 * MIN_FRAME) as f64;

/// Initial unconfirmed byte budget (64 KiB).
pub const INITIAL_BUDGET: f64 = 64.0 * 1024.0;

/// Maximum unconfirmed byte budget (32 MiB).
pub const MAX_BUDGET: f64 = (32u64 << 20) as f64;

/// AIMD additive increase per round trip once slow-start exits (32 KiB).
pub const BUDGET_STEP: f64 = 32.0 * 1024.0;

/// Maximum simultaneous trailing `T_PING` probes in flight.
pub const MAX_PROBES: usize = 4;

/// Base-RTT history bucket duration in milliseconds (1 minute).
pub const BASE_BUCKET_MS: f64 = 60_000.0;

/// Number of 1-minute buckets retained in base-RTT history (10 minutes).
pub const BASE_BUCKETS: usize = 10;

#[derive(Debug, Clone, Copy)]
struct BaseBucket {
    since_ms: f64,
    min_rtt_ms: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct WrittenEntry {
    pub stream_id: u32,
    pub end: u64,
    pub bytes: u64,
}

/// Sender-side LEDBAT/AIMD congestion control state for one yamux session.
#[derive(Debug)]
pub struct LedbatController {
    sent: u64,
    confirmed: u64,
    budget: f64,
    written: VecDeque<WrittenEntry>,
    probes: usize,
    probed_at: u64,
    limited: bool,
    slow_start: bool,
    base_rtts: VecDeque<BaseBucket>,
}

impl Default for LedbatController {
    fn default() -> Self {
        Self::new()
    }
}

impl LedbatController {
    pub fn new() -> Self {
        Self {
            sent: 0,
            confirmed: 0,
            budget: INITIAL_BUDGET,
            written: VecDeque::new(),
            probes: 0,
            probed_at: 0,
            limited: false,
            slow_start: true,
            base_rtts: VecDeque::new(),
        }
    }

    /// Current unconfirmed byte budget in `[MIN_BUDGET, MAX_BUDGET]`.
    pub fn budget(&self) -> f64 {
        self.budget
    }

    /// Total data bytes (headers + payloads) written to the connection so far.
    pub fn sent(&self) -> u64 {
        self.sent
    }

    /// Data bytes confirmed delivered to the peer via trailing `T_PING` probes.
    pub fn confirmed(&self) -> u64 {
        self.confirmed
    }

    /// Unconfirmed bytes currently in flight (`sent - confirmed`).
    pub fn inflight(&self) -> u64 {
        self.sent.saturating_sub(self.confirmed)
    }

    /// Number of trailing `T_PING` probes currently in flight.
    pub fn probes_in_flight(&self) -> usize {
        self.probes
    }

    /// Next data frame payload size: `floor(budget / 8)` clamped to `[4 KiB, 32 KiB]`.
    pub fn frame_size(&self) -> usize {
        let eighth = (self.budget / 8.0).floor() as usize;
        eighth.clamp(MIN_FRAME, MAX_FRAME)
    }

    /// Returns whether a stream with `stream_unconfirmed` bytes currently in flight
    /// is allowed to emit its next data frame right now.
    ///
    /// Implements the single-frame stream bypass (`stream_unconfirmed < frame_size`)
    /// so interactive terminal keystrokes and small RPCs are never queued behind
    /// a bulk transfer.
    pub fn can_send(&mut self, stream_unconfirmed: u64) -> bool {
        let frame = self.frame_size() as u64;
        if (self.inflight() as f64) >= self.budget && stream_unconfirmed >= frame {
            self.limited = true;
            false
        } else {
            true
        }
    }

    /// Records a data frame admitted onto the wire (`bytes = HEADER_LEN + payload.len()`).
    pub fn record_sent(&mut self, stream_id: u32, bytes: u64) {
        self.sent = self.sent.saturating_add(bytes);
        self.written.push_back(WrittenEntry {
            stream_id,
            end: self.sent,
            bytes,
        });
    }

    /// Decides whether a new trailing `T_PING` probe should be emitted behind
    /// the data written so far. When `Some(at)` is returned, the caller must
    /// emit a `T_PING | SYN` and pass `at` back to [`Self::on_probe_ack`] on ACK.
    pub fn maybe_start_probe(&mut self) -> Option<u64> {
        if self.sent == self.confirmed || self.probes >= MAX_PROBES {
            return None;
        }
        if self.probes > 0
            && ((self.sent.saturating_sub(self.probed_at)) as f64)
                < self.budget / (MAX_PROBES as f64)
        {
            return None;
        }
        let at = self.sent;
        self.probed_at = at;
        self.probes += 1;
        Some(at)
    }

    /// Processes a trailing `T_PING | ACK` confirming delivery up to `at` with
    /// measured `rtt_ms` at timestamp `now_ms`.
    ///
    /// Invokes `on_confirmed(stream_id, bytes)` for every confirmed frame entry
    /// so the caller can decrement each stream's `unconfirmed` counter.
    pub fn on_probe_ack<F>(&mut self, at: u64, rtt_ms: f64, now_ms: f64, mut on_confirmed: F)
    where
        F: FnMut(u32, u64),
    {
        self.probes = self.probes.saturating_sub(1);
        let rtt = rtt_ms.max(0.0);
        let acked = at.saturating_sub(self.confirmed) as f64;
        if at > self.confirmed {
            self.confirmed = at;
        }
        while let Some(front) = self.written.front() {
            if front.end <= at {
                let entry = self.written.pop_front().expect("checked front");
                on_confirmed(entry.stream_id, entry.bytes);
            } else {
                break;
            }
        }

        let base = self.update_base_rtt(rtt, now_ms);
        let queue_delay = rtt - base;
        let off = ((TARGET_QUEUE_MS - queue_delay) / TARGET_QUEUE_MS).clamp(-1.0, 1.0);

        let change = if off < 0.0 {
            self.slow_start = false;
            (off * acked) / 2.0
        } else if self.limited {
            if self.slow_start {
                off * acked
            } else {
                (off * acked * BUDGET_STEP) / self.budget
            }
        } else {
            0.0
        };

        self.budget = (self.budget + change).clamp(MIN_BUDGET, MAX_BUDGET);
        self.limited = false;
    }

    fn update_base_rtt(&mut self, rtt_ms: f64, now_ms: f64) -> f64 {
        if let Some(last) = self.base_rtts.back_mut() {
            if now_ms - last.since_ms < BASE_BUCKET_MS {
                last.min_rtt_ms = last.min_rtt_ms.min(rtt_ms);
            } else {
                self.base_rtts.push_back(BaseBucket {
                    since_ms: now_ms,
                    min_rtt_ms: rtt_ms,
                });
            }
        } else {
            self.base_rtts.push_back(BaseBucket {
                since_ms: now_ms,
                min_rtt_ms: rtt_ms,
            });
        }

        // Expire old buckets by age, not count, so idle periods do not preserve stale minimums.
        let window_ms = (BASE_BUCKETS as f64) * BASE_BUCKET_MS;
        while let Some(front) = self.base_rtts.front() {
            if now_ms - front.since_ms >= window_ms {
                self.base_rtts.pop_front();
            } else {
                break;
            }
        }

        self.base_rtts
            .iter()
            .map(|b| b.min_rtt_ms)
            .fold(f64::INFINITY, f64::min)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_size_and_budget_bounds() {
        let mut ctrl = LedbatController::new();
        assert_eq!(ctrl.budget(), INITIAL_BUDGET);
        assert_eq!(ctrl.frame_size(), 8 * 1024); // 64 KiB / 8

        // Single-frame bypass permits a stream with unconfirmed < frame even over budget.
        ctrl.record_sent(1, 100 * 1024);
        assert!(!ctrl.can_send(16 * 1024)); // bulk stream blocked
        assert!(ctrl.can_send(0)); // interactive stream bypasses!
        assert!(ctrl.can_send(4 * 1024)); // < 8 KiB still bypasses
    }

    #[test]
    fn queue_delay_shrinks_budget_and_base_rtt_expires_by_age() {
        let mut ctrl = LedbatController::new();
        ctrl.record_sent(1, 64 * 1024);
        let at1 = ctrl.maybe_start_probe().unwrap();
        // Establish 20ms base RTT at t=100ms while limited -> slow start grows budget.
        assert!(!ctrl.can_send(64 * 1024));
        ctrl.on_probe_ack(at1, 20.0, 100.0, |_, _| {});
        let grown = ctrl.budget();
        assert!(grown > INITIAL_BUDGET);

        // Now simulate 120ms RTT (100ms queueing delay > 50ms target) -> exits slow start and shrinks.
        ctrl.record_sent(1, 64 * 1024);
        let at2 = ctrl.maybe_start_probe().unwrap();
        ctrl.on_probe_ack(at2, 120.0, 220.0, |_, _| {});
        assert!(ctrl.budget() < grown);

        // Jump 15 minutes ahead (past 10x1min history) with new route RTT = 120ms.
        // Old 20ms base RTT expires by age, so 120ms becomes the new base RTT (0ms queue delay)!
        let before_route = ctrl.budget();
        ctrl.record_sent(1, before_route as u64 + 8192);
        assert!(!ctrl.can_send(before_route as u64));
        let at3 = ctrl.maybe_start_probe().unwrap();
        ctrl.on_probe_ack(at3, 120.0, 15.0 * 60_000.0, |_, _| {});
        assert!(ctrl.budget() > before_route);
    }
}
