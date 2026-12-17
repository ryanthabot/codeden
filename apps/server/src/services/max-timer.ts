/** The longest delay a timer takes (about 24.8 days): Node fires a longer one at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A delay armed in steps when it is longer than a timer can take. */
export interface ChunkedTimer {
  /** The timer armed now: a wait armed in steps replaces it after each step. */
  timer: unknown;
  cancelled: boolean;
}

/**
 * Arm `onDue` to run once `at` has passed. A timer takes at most `MAX_TIMER_MS`: Node fires a
 * longer delay at once, so a wait further out is armed in steps, each for the time left, and the
 * callback runs only once the target time has passed.
 */
export function armChunkedTimer(opts: {
  at: number;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  onDue: () => void;
}): ChunkedTimer {
  const armed: ChunkedTimer = { timer: undefined, cancelled: false };
  const arm = () => {
    if (armed.cancelled) return;
    const left = opts.at - opts.now();
    armed.timer = opts.setTimer(
      () => {
        if (armed.cancelled) return;
        // The step is over but the target is not: arm the rest instead of running early.
        if (opts.now() < opts.at) {
          arm();
          return;
        }
        opts.onDue();
      },
      Math.max(0, Math.min(left, MAX_TIMER_MS)),
    );
  };
  arm();
  return armed;
}

/** Cancel a chunked timer so it never runs. */
export function cancelChunkedTimer(
  armed: ChunkedTimer,
  clearTimer: (handle: unknown) => void,
): void {
  armed.cancelled = true;
  clearTimer(armed.timer);
}
