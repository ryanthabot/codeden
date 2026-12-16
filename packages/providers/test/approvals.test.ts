import type { AgentEvent, ItemOf } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { ApprovalBroker } from "../src/approvals";

/** A request that waits on the user, answered by id. */
const item: ItemOf<"approval_request"> = {
  id: "approval-r1",
  kind: "approval_request",
  status: "in_progress",
  requestId: "r1",
  action: "command",
  title: "Run `git status`",
  command: "git status",
  options: ["allow_once", "allow_session", "deny"],
};

describe("ApprovalBroker", () => {
  it("asks once for the same request, and answers every caller", async () => {
    const events: AgentEvent[] = [];
    const broker = new ApprovalBroker((event) => events.push(event));
    const ctx = { threadId: "t1", turnId: "u1" };
    const first = broker.request(ctx, item);
    const again = broker.request(ctx, item);
    expect(events.filter((e) => e.type === "item.started")).toHaveLength(1);

    broker.respond("r1", { kind: "approval", decision: "allow_once" });
    await expect(first).resolves.toMatchObject({ kind: "approval", decision: "allow_once" });
    await expect(again).resolves.toMatchObject({ kind: "approval", decision: "allow_once" });
    expect(events.filter((e) => e.type === "item.completed")).toHaveLength(1);
  });
});
