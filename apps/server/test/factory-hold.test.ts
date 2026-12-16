import type { FactoryHoldResult } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Held work (§10.1): an issue with the hold label is parked, so its failed item waits like its
 * queued work does. The loop never puts it back by itself (no verification, no agent turn) and it
 * never counts as a drain's work in flight (#200).
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, enable, backlogItem } = factorySteps(() => env);

/** An item that failed for an infrastructure reason, with its PR open; optionally held. */
async function failedItem(
  opts: { hold?: boolean } = {},
): Promise<{ id: string; builder: string; held?: FactoryHoldResult }> {
  env = createFactoryEnv();
  await enable();
  const issue = env.gh.openIssue({
    projectId: env.project.id,
    title: "Held work",
    author: "codeden",
  });
  const created = backlogItem("Held work", issue.number);
  await tick();
  const builder = item(created.id).builderSessionId as string;
  env.gh.openPr({ sessionId: builder, title: "Held work", files: ["src/a.ts"] });
  await env.setStatus(builder, "idle");
  env.factory.data.updateItem(created.id, (i) => ({
    ...i,
    stage: "failed",
    failureKind: "infrastructure",
    reason: "The builder session failed: the runner went away",
    finishedAt: new Date().toISOString(),
  }));
  const held = opts.hold
    ? await env.factory.hold(
        env.project.id,
        { issueNumber: issue.number, reason: "parked" },
        "user",
      )
    : undefined;
  return { id: created.id, builder, held };
}

describe("a held issue's failed item (#200)", () => {
  it("is not recovered and started while its issue is held", async () => {
    const { id, held } = await failedItem({ hold: true });
    const starts = env.starts.length;
    await tick();
    expect(item(id).stage).toBe("failed");
    expect(env.starts.length).toBe(starts);
    // The hold answer says what happens: no new run until the issue is released.
    expect(held?.message).toMatch(/won't run it again until it is released/);
    // The factory view lists it under Held, as parked, with the recorded reason.
    expect((await env.factory.status(env.project.id)).held).toContainEqual(
      expect.objectContaining({ itemId: id, kind: "recorded", reason: "parked" }),
    );
  });

  it("doesn't hold a drain", async () => {
    await failedItem({ hold: true });
    const res = await env.factory.setKillSwitch(env.project.id, true, { mode: "drain" });
    expect(res.inFlight).toBe(0);
    expect(res.draining).toBe(false);
  });

  it("an unheld one still recovers", async () => {
    const { id } = await failedItem();
    await tick();
    expect(item(id).stage).toBe("verifying");
  });
});
