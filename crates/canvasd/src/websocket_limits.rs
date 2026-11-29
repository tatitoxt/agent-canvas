//! Per-connection ingress budgets for authenticated WebSocket clients.
//!
//! Control messages are much less frequent than terminal input. Keep separate
//! budgets so a burst of PTY keystrokes cannot starve orchestration commands,
//! and allow an 8 MiB initial PTY paste while bounding sustained input.

use std::time::Instant;

const CONTROL_FRAME_BURST: f64 = 60.0;
const CONTROL_FRAMES_PER_SECOND: f64 = 5.0;
const CONTROL_BYTES_BURST: f64 = (8 * 1024 * 1024) as f64;
const CONTROL_BYTES_PER_SECOND: f64 = (1024 * 1024) as f64;
// Xterm can emit one short binary frame per key event (including very fast
// programmatic typing). Keep a large burst for that normal batching pattern,
// while the sustained cap still bounds per-connection frame processing.
const PTY_FRAME_BURST: f64 = 4096.0;
const PTY_FRAMES_PER_SECOND: f64 = 512.0;
const PTY_BYTES_BURST: f64 = (8 * 1024 * 1024) as f64;
const PTY_BYTES_PER_SECOND: f64 = (512 * 1024) as f64;

/// A connection-local token bucket for control and terminal input frames.
#[derive(Debug)]
pub struct WsIngressLimiter {
    last_refill: Instant,
    control_frames: f64,
    control_bytes: f64,
    pty_frames: f64,
    pty_bytes: f64,
}

impl Default for WsIngressLimiter {
    fn default() -> Self {
        Self::at(Instant::now())
    }
}

impl WsIngressLimiter {
    fn at(now: Instant) -> Self {
        Self {
            last_refill: now,
            control_frames: CONTROL_FRAME_BURST,
            control_bytes: CONTROL_BYTES_BURST,
            pty_frames: PTY_FRAME_BURST,
            pty_bytes: PTY_BYTES_BURST,
        }
    }

    /// Admit one JSON control message. A rejected message does not consume
    /// budget from either bucket.
    pub fn admit_control(&mut self, bytes: usize) -> bool {
        self.admit_control_at(bytes, Instant::now())
    }

    fn admit_control_at(&mut self, bytes: usize, now: Instant) -> bool {
        self.refill(now);
        let bytes = bytes as f64;
        if self.control_frames < 1.0 || self.control_bytes < bytes {
            return false;
        }
        self.control_frames -= 1.0;
        self.control_bytes -= bytes;
        true
    }

    /// Admit one binary PTY input frame. The byte budget has an 8 MiB burst
    /// for paste compatibility and a sustained rate far above human typing.
    pub fn admit_pty(&mut self, bytes: usize) -> bool {
        self.admit_pty_at(bytes, Instant::now())
    }

    fn admit_pty_at(&mut self, bytes: usize, now: Instant) -> bool {
        self.refill(now);
        let bytes = bytes as f64;
        if self.pty_frames < 1.0 || self.pty_bytes < bytes {
            return false;
        }
        self.pty_frames -= 1.0;
        self.pty_bytes -= bytes;
        true
    }

    fn refill(&mut self, now: Instant) {
        let elapsed = now
            .saturating_duration_since(self.last_refill)
            .as_secs_f64();
        self.last_refill = now;
        self.control_frames =
            (self.control_frames + elapsed * CONTROL_FRAMES_PER_SECOND).min(CONTROL_FRAME_BURST);
        self.control_bytes =
            (self.control_bytes + elapsed * CONTROL_BYTES_PER_SECOND).min(CONTROL_BYTES_BURST);
        self.pty_frames = (self.pty_frames + elapsed * PTY_FRAMES_PER_SECOND).min(PTY_FRAME_BURST);
        self.pty_bytes = (self.pty_bytes + elapsed * PTY_BYTES_PER_SECOND).min(PTY_BYTES_BURST);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn control_burst_is_bounded_and_refills() {
        let start = Instant::now();
        let mut limiter = WsIngressLimiter::at(start);
        for _ in 0..CONTROL_FRAME_BURST as usize {
            assert!(limiter.admit_control_at(2, start));
        }
        assert!(!limiter.admit_control_at(2, start));
        assert!(limiter.admit_control_at(2, start + Duration::from_millis(200)));
    }

    #[test]
    fn pty_allows_large_paste_then_bounds_sustained_bytes() {
        let start = Instant::now();
        let mut limiter = WsIngressLimiter::at(start);
        assert!(limiter.admit_pty_at(8 * 1024 * 1024, start));
        assert!(!limiter.admit_pty_at(1, start));
        assert!(limiter.admit_pty_at(512 * 1024, start + Duration::from_secs(1)));
    }

    #[test]
    fn pty_frame_flood_is_bounded_without_affecting_control_budget() {
        let start = Instant::now();
        let mut limiter = WsIngressLimiter::at(start);
        for _ in 0..PTY_FRAME_BURST as usize {
            assert!(limiter.admit_pty_at(1, start));
        }
        assert!(!limiter.admit_pty_at(1, start));
        assert!(limiter.admit_control_at(2, start));
    }

    #[test]
    fn rejected_oversized_frame_does_not_consume_available_budget() {
        let start = Instant::now();
        let mut limiter = WsIngressLimiter::at(start);
        assert!(!limiter.admit_control_at(9 * 1024 * 1024, start));
        assert!(limiter.admit_control_at(2, start));
        assert!(!limiter.admit_pty_at(9 * 1024 * 1024, start));
        assert!(limiter.admit_pty_at(1, start));
    }
}
