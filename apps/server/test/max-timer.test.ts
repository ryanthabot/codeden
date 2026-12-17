import { describe, expect, it, vi } from "vitest";
import { armChunkedTimer, MAX_TIMER_MS } from "../src/services/max-timer";

describe("armChunkedTimer", () => {
  it("runs a short wait in one timer", () => {
    let now = 0;
    const timers = new Map<number, { ms: number; fn: () => void }>();
    let next = 0;
    const setTimer = (fn: () => void, ms: number) => {
      const id = ++next;
      timers.set(id, { ms, fn });
      return id;
    };
    const clearTimer = (id: unknown) => {
      timers.delete(id as number);
    };
    const onDue = vi.fn();

    armChunkedTimer({ at: 5_000, now: () => now, setTimer, clearTimer, onDue });

    expect(next).toBe(1);
    expect([...timers.values()][0]?.ms).toBe(5_000);

    now = 5_000;
    [...timers.values()][0]?.fn();

    expect(onDue).toHaveBeenCalledTimes(1);
  });

  it("arms a wait past MAX_TIMER_MS in steps and runs only once the target time has passed", () => {
    let now = 0;
    const timers = new Map<number, { ms: number; fn: () => void }>();
    let next = 0;
    const setTimer = (fn: () => void, ms: number) => {
      const id = ++next;
      timers.set(id, { ms, fn });
      return id;
    };
    const clearTimer = (id: unknown) => {
      timers.delete(id as number);
    };
    const onDue = vi.fn();
    const month = 30 * 24 * 60 * 60_000;

    armChunkedTimer({ at: month, now: () => now, setTimer, clearTimer, onDue });

    // First step is capped at the timer limit.
    expect(next).toBe(1);
    const first = [...timers.values()][0];
    expect(first?.ms).toBe(MAX_TIMER_MS);

    // The capped step fires before the target: do not run early, arm the rest.
    now = MAX_TIMER_MS;
    first?.fn();
    expect(onDue).not.toHaveBeenCalled();
    expect(next).toBe(2);
    expect([...timers.values()].at(-1)?.ms).toBe(month - MAX_TIMER_MS);

    // At the target time it runs once.
    now = month;
    [...timers.values()].at(-1)?.fn();
    expect(onDue).toHaveBeenCalledTimes(1);
  });
});
