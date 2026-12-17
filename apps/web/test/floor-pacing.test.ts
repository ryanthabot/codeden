import { describe, expect, it } from "vitest";
import {
  FramePacer,
  IDLE_FPS_TIERS,
  MAX_IDLE_FPS,
  MIN_IDLE_FPS,
} from "@/components/factory-view/floor/pacing";

/** Feed `frames` samples of `ms`, returning the final rate. */
function run(pacer: FramePacer, ms: number, frames: number): number {
  let rate = pacer.rate;
  for (let i = 0; i < frames; i++) rate = pacer.sample(ms);
  return rate;
}

describe("floor frame pacing", () => {
  it("keeps the top rate on a machine with room to spare", () => {
    const pacer = new FramePacer();
    expect(run(pacer, 4, 300)).toBe(MAX_IDLE_FPS);
  });

  it("steps down one tier at a time under sustained expensive frames", () => {
    const pacer = new FramePacer();
    // 40 ms per frame: over half of 30 fps's budget, then of 20's, then of 15's.
    expect(run(pacer, 40, 8)).toBe(20);
    expect(run(pacer, 40, 8)).toBe(15);
    expect(run(pacer, 40, 8)).toBe(10);
  });

  it("never goes below the floor", () => {
    const pacer = new FramePacer();
    expect(run(pacer, 5000, 500)).toBe(MIN_IDLE_FPS);
  });

  it("steps back up after sustained cheap frames", () => {
    const pacer = new FramePacer();
    run(pacer, 40, 500);
    expect(pacer.rate).toBe(MIN_IDLE_FPS);
    expect(run(pacer, 2, 30)).toBe(15);
    expect(run(pacer, 2, 30)).toBe(20);
    expect(run(pacer, 2, 30)).toBe(MAX_IDLE_FPS);
  });

  it("ignores a single slow frame", () => {
    const pacer = new FramePacer();
    run(pacer, 40, IDLE_FPS_TIERS.length - 1);
    expect(pacer.sample(4)).toBe(MAX_IDLE_FPS);
    expect(run(pacer, 40, 7)).toBe(MAX_IDLE_FPS);
  });
});
