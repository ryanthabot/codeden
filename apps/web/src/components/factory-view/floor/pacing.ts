/**
 * Floor frame pacing (#7): how often the idle loops need to draw, from what a frame costs.
 *
 * The floor runs beside agents that are using the same machine, so a fixed rate is wrong at
 * both ends: 30 frames a second is wasted work on a busy 6-core laptop, and 10 would look
 * frozen on a fast desktop. The stage measures its own frames, and this paces them to a rate
 * whose frame budget is at least half free for everything else - the automatic default for
 * small and large PCs alike.
 */

/** Idle rates, smoothest first. A busy machine steps down through them, a fast one back up. */
export const IDLE_FPS_TIERS = [30, 20, 15, 10] as const;
export const MAX_IDLE_FPS: number = IDLE_FPS_TIERS[0];
export const MIN_IDLE_FPS: number = IDLE_FPS_TIERS[IDLE_FPS_TIERS.length - 1] as number;

/** A frame may use this share of its tier's budget; the rest is left to the agents and the UI. */
const BUSY_SHARE = 0.5;
/** The next tier up is only taken when a frame fits this share of its budget. */
const EASY_SHARE = 0.25;
/** Consecutive frames over budget before stepping down, and under it before stepping up. */
const DOWN_AFTER = 8;
const UP_AFTER = 30;

/**
 * Keeps the idle rate for the frames the stage draws. Feed it each idle frame's main-thread
 * cost with `sample`; it answers the rate to use from now on. Camera moves are not idle frames
 * (they draw every display frame anyway) and are not fed to it.
 */
export class FramePacer {
  private fps: number = MAX_IDLE_FPS;
  private slow = 0;
  private fast = 0;

  /** The idle rate now, in frames a second. */
  get rate(): number {
    return this.fps;
  }

  /** One idle frame's cost in ms; returns the rate to use from now on. */
  sample(frameMs: number): number {
    const budget = 1000 / this.fps;
    if (frameMs > budget * BUSY_SHARE) {
      this.fast = 0;
      this.slow += 1;
      if (this.slow >= DOWN_AFTER) this.step(-1);
    } else if (frameMs < budget * EASY_SHARE) {
      this.slow = 0;
      this.fast += 1;
      if (this.fast >= UP_AFTER) this.step(1);
    } else {
      this.slow = 0;
      this.fast = 0;
    }
    return this.fps;
  }

  /** Move one tier; `delta` 1 is faster, -1 slower. The ends stay. */
  private step(delta: 1 | -1): void {
    const at = IDLE_FPS_TIERS.indexOf(this.fps as (typeof IDLE_FPS_TIERS)[number]);
    const next = Math.min(IDLE_FPS_TIERS.length - 1, Math.max(0, at - delta));
    this.fps = IDLE_FPS_TIERS[next] as number;
    this.slow = 0;
    this.fast = 0;
  }
}
