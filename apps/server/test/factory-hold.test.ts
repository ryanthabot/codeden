import type { FactoryHoldResult } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { BUILDER_FAILED_REASON } from "../src/services/factory/turn-race";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Held work (§10.1): an issue with the hold label is parked, so its failed item waits like its
 * queued work does. The loop never puts it back by itself (no verification, no agent turn) and it
 * never counts as a drain's work in flight (#200). A hold or release reason is agent text, so a
 * secret in it never reaches the loop's records, the item's note or the issue comment (#219).
 */

/** A GitHub token, one of the formats the redactor knows. */
const SECRET = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const BEARER = "abc123def456";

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

  it("doesn't count against the work-in-progress limit (#239)", async () => {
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
    await tick();
    // Its PR is open and linked to the item before it fails.
    expect(item(created.id).stage).toBe("verifying");
    expect(item(created.id).pr).not.toBeNull();
    env.factory.data.updateItem(created.id, (i) => ({
      ...i,
      stage: "failed",
      failureKind: "infrastructure",
      reason: "The builder session failed: the runner went away",
      finishedAt: new Date().toISOString(),
    }));
    await env.factory.hold(env.project.id, { issueNumber: issue.number, reason: "parked" }, "user");
    // The smallest limit: one open PR that counts would hold the factory.
    const loop = env.factory.data.loopOrNew(env.project.id, env.now());
    env.factory.data.saveLoop({ ...loop, tuning: { ...loop.tuning, maxOpenPrs: 1 } });
    const wip = (await env.factory.status(env.project.id)).wip;
    expect(wip.openPrs).toBe(0);
    expect(wip.holding).toBe(false);
    // So new builds from the queue still start.
    const next = backlogItem("Next work", 4);
    await tick();
    expect(item(next.id).stage).toBe("building");
    // Released, it is the loop's work again and counts.
    await env.factory.release(env.project.id, { issueNumber: issue.number }, "user");
    expect((await env.factory.status(env.project.id)).wip).toMatchObject({
      openPrs: 1,
      holding: true,
    });
  });

  it("an unheld one still recovers", async () => {
    const { id } = await failedItem();
    await tick();
    expect(item(id).stage).toBe("verifying");
  });
});

describe("a held issue's turn-race failure (#240)", () => {
  /**
   * An item whose builder was marked failed by a message racing its turn, held. `busyBuilder`
   * keeps the builder in its turn: the recovery then only puts the item back to building.
   */
  async function turnRaceItem(opts: { busyBuilder?: boolean } = {}) {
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
    if (!opts.busyBuilder) await env.setStatus(builder, "failed");
    env.inbox.raiseRunFailed(
      env.repo.get(builder),
      "turn",
      "A turn is already running for this session",
    );
    env.factory.data.updateItem(created.id, (i) => ({
      ...i,
      stage: "failed",
      failureKind: "infrastructure",
      reason: BUILDER_FAILED_REASON,
      finishedAt: new Date().toISOString(),
    }));
    await env.factory.hold(env.project.id, { issueNumber: issue.number, reason: "parked" }, "user");
    return { id: created.id, builder };
  }

  it("isn't put back to building while held", async () => {
    const { id } = await turnRaceItem({ busyBuilder: true });
    await tick();
    expect(item(id).stage).toBe("failed");
  });

  it("isn't told to carry on while held", async () => {
    const { id, builder } = await turnRaceItem();
    await tick();
    expect(env.messages.filter((m) => m.sessionId === builder)).toEqual([]);
    expect(item(id).stage).toBe("failed");
    // Released, the next tick resumes it as before.
    await env.factory.release(
      env.project.id,
      { issueNumber: item(id).issue?.number as number },
      "user",
    );
    await tick();
    expect(env.messages.filter((m) => m.sessionId === builder)).not.toEqual([]);
    expect(item(id).stage).toBe("building");
  });
});

describe("a hold or release reason (#219)", () => {
  it("is redacted where it is recorded, noted and posted", async () => {
    env = createFactoryEnv();
    await enable();
    const issue = env.gh.openIssue({
      projectId: env.project.id,
      title: "Held work",
      author: "codeden",
    });
    const created = backlogItem("Held work", issue.number);
    const posted = () => env.gh.comments.map((c) => c.body).join("\n");

    await env.factory.hold(
      env.project.id,
      { issueNumber: issue.number, reason: `waiting on the deploy: GITHUB_TOKEN=${SECRET}` },
      "pm",
    );
    const recorded = JSON.stringify(env.factory.data.loop(env.project.id)?.holds);
    expect(recorded).toContain("[redacted]");
    expect(recorded).not.toContain(SECRET);
    expect(posted()).toContain("waiting on the deploy");
    expect(posted()).not.toContain(SECRET);

    await env.factory.release(
      env.project.id,
      {
        issueNumber: issue.number,
        reason: `prerequisite merged; the log had Authorization: Bearer ${BEARER}`,
      },
      "pm",
    );
    expect(item(created.id).note).toContain("[redacted]");
    expect(item(created.id).note).not.toContain(BEARER);
    expect(posted()).toContain("prerequisite merged");
    expect(posted()).not.toContain(BEARER);

    // An ordinary reason is kept as it is.
    await env.factory.hold(
      env.project.id,
      { issueNumber: issue.number, reason: "waiting on #412" },
      "pm",
    );
    expect(JSON.stringify(env.factory.data.loop(env.project.id)?.holds)).toContain(
      "waiting on #412",
    );
    expect(posted()).toContain("waiting on #412");
  });
});
