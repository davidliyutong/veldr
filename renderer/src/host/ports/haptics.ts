/** Trackpad haptic feedback (macOS Force Touch). */
export interface HapticsPort {
  /** Whether the host supports haptic ticks. */
  readonly available: boolean;
  /** Triggers a single subtle haptic tick when supported. */
  tick(): void;
}
