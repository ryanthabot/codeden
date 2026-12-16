import { type Session, Settings } from "@codeden/contracts";
import { describe, expect, it } from "vitest";

const GiB = 1024 ** 3;

const session = (id: string, projectId: string | null, role: Session["role"] = "agent") =>
  ({ id, projectId, role, createdAt: new Date().toISOString() }) as Session;

describe("shared turn limit", () => {
  it("has a setting for the most turns at once", () => {
    const settings = Settings.parse({});
    expect(settings.sessions.maxConcurrentTurns).toBe("auto");
    expect(settings.sessions.memoryReserveGb).toBeGreaterThan(0);
    expect(
      Settings.parse({ sessions: { maxConcurrentTurns: 3 } }).sessions.maxConcurrentTurns,
    ).toBe(3);
  });

  it("sizes the automatic limit from the machine's cores and memory", async () => {
    const { automaticTurnLimit } = await import("../src/services/sessions/turn-slots");
    expect(automaticTurnLimit(32 * GiB, 6)).toBe(3);
    expect(automaticTurnLimit(8 * GiB, 6)).toBe(2);
    expect(automaticTurnLimit(64 * GiB, 32)).toBe(8);
    expect(automaticTurnLimit(1 * GiB, 1)).toBe(1);
  });

  it("limits turns across all projects, not per project", async () => {
    const { TurnSlots } = await import("../src/services/sessions/turn-slots");
    const slots = new TurnSlots({
      limit: () => 1,
      availableMemory: async () => 64 * GiB,
      reserveBytes: () => 2 * GiB,
    });
    const first = await slots.admit(session("a", "project-1"));
    expect(first.granted).toBe(true);
    const second = await slots.admit(session("b", "project-2"));
    expect(second.granted).toBe(false);
    if (!second.granted) expect(second.wait.reason).toMatch(/turn/i);
  });

  it("does not start a turn while free memory is below the reserve", async () => {
    const { TurnSlots } = await import("../src/services/sessions/turn-slots");
    const slots = new TurnSlots({
      limit: () => 4,
      availableMemory: async () => 1 * GiB,
      reserveBytes: () => 2 * GiB,
    });
    const admission = await slots.admit(session("a", "project-1"));
    expect(admission.granted).toBe(false);
    if (!admission.granted) expect(admission.wait.reason).toMatch(/memory/i);
  });

  it("needs room for one turn's memory estimate above the reserve", async () => {
    const { MEMORY_PER_TURN_BYTES, TurnSlots } = await import(
      "../src/services/sessions/turn-slots"
    );
    const reserve = 2 * GiB;
    const slots = (available: number) =>
      new TurnSlots({
        limit: () => 4,
        availableMemory: async () => available,
        reserveBytes: () => reserve,
      });

    // Just below the boundary: above the reserve alone, but not enough for a turn's estimate.
    const tight = await slots(reserve + MEMORY_PER_TURN_BYTES - 1).admit(session("a", "project-1"));
    expect(tight.granted).toBe(false);
    if (!tight.granted) {
      expect(tight.wait.reason).toMatch(/memory/i);
      expect(tight.wait.reason).toMatch(/4\.0 GB/);
    }

    // At the boundary and just above it: the reserve plus the estimate is free, so it starts.
    const exact = await slots(reserve + MEMORY_PER_TURN_BYTES).admit(session("b", "project-1"));
    expect(exact.granted).toBe(true);
    const roomy = await slots(reserve + MEMORY_PER_TURN_BYTES + 1).admit(session("c", "project-1"));
    expect(roomy.granted).toBe(true);
  });

  it("keeps the orchestrator and project managers outside the limit", async () => {
    const { TurnSlots } = await import("../src/services/sessions/turn-slots");
    const slots = new TurnSlots({
      limit: () => 1,
      availableMemory: async () => 64 * GiB,
      reserveBytes: () => 2 * GiB,
    });
    const held = await slots.admit(session("agent", "project-1"));
    expect(held.granted).toBe(true);
    expect((await slots.admit(session("orchestrator", null, "orchestrator"))).granted).toBe(true);
    expect((await slots.admit(session("pm", "project-1", "pm"))).granted).toBe(true);
  });

  it("does not let one project take every slot while another project waits", async () => {
    const { TurnSlots } = await import("../src/services/sessions/turn-slots");
    const slots = new TurnSlots({
      limit: () => 2,
      availableMemory: async () => 64 * GiB,
      reserveBytes: () => 2 * GiB,
    });
    expect((await slots.admit(session("a1", "project-1"))).granted).toBe(true);
    // Nobody else waits: one project may use every slot (a lone project is not cut in half).
    expect((await slots.admit(session("a2", "project-1"))).granted).toBe(true);
    // project-2 has work: it waits for a slot...
    expect((await slots.admit(session("b1", "project-2"))).granted).toBe(false);
    slots.release("a2");
    // ...and project-1 may not take the freed one back while it does.
    expect((await slots.admit(session("a3", "project-1"))).granted).toBe(false);
    expect((await slots.admit(session("b1", "project-2"))).granted).toBe(true);
  });
});
