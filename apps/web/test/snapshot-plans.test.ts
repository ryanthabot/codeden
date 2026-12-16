import {
  type CrossProjectPlan,
  type EventEnvelope,
  SNAPSHOT_CROSS_PROJECT_PLANS_PER_GROUP,
  type Snapshot,
} from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { MockWorld } from "@/lib/api/mock/world";
import { applyDomainEvent } from "@/lib/snapshot-reducer";

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

function plan(groupId: string, i: number, createdAt: string): CrossProjectPlan {
  return {
    id: `${groupId}-${String(i).padStart(3, "0")}`,
    groupId,
    groupName: groupId,
    brief: `Brief ${i}`,
    title: null,
    parts: [],
    createdAt,
    updatedAt: createdAt,
  };
}

function created(snap: Snapshot, next: CrossProjectPlan): Snapshot {
  const env = {
    seq: snap.seq + 1,
    ts: next.createdAt,
    sessionId: null,
    type: "crossProjectPlan.created",
    payload: { plan: next },
  } as EventEnvelope;
  return applyDomainEvent(snap, env);
}

describe("applyDomainEvent: cross-project plans (#68)", () => {
  it("keeps the newest plans per group, like a reload", () => {
    const MAX = SNAPSHOT_CROSS_PROJECT_PLANS_PER_GROUP;
    const total = MAX + 5;
    let snap: Snapshot = { ...new MockWorld().snapshot, crossProjectPlans: [] };

    for (let i = 0; i < total; i++) {
      // The fifth and sixth plans share a timestamp at the cap's edge: the id breaks the tie,
      // newest first, as the server's snapshotPlans() orders them.
      snap = created(snap, plan("group-a", i, i === 5 ? at(4) : at(i)));
      if (i % 8 === 0) snap = created(snap, plan("group-b", i, at(i)));
    }

    const groupA = snap.crossProjectPlans.filter((p) => p.groupId === "group-a");
    expect(groupA.map((p) => p.id)).toEqual(
      Array.from({ length: MAX }, (_, n) => `group-a-${String(total - MAX + n).padStart(3, "0")}`),
    );
    // The other group keeps every plan it got.
    expect(snap.crossProjectPlans.filter((p) => p.groupId === "group-b")).toHaveLength(4);
    // Oldest first, the order the snapshot (and a reload) uses.
    const order = snap.crossProjectPlans.map((p) => `${p.createdAt}/${p.id}`);
    expect(order).toEqual([...order].sort());
  });
});
