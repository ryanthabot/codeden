import type { ChecksState, FactoryItem, FactoryLoop, InboxItem, Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import { resumeWhenGreen, revertLanded } from "../src/services/factory/revert";
import { regressionPausePrefix, revertBlocked } from "../src/services/factory/revert-blocked";
import { revertStillRed } from "../src/services/factory/revert-watch";

/**
 * Issue #251: a regression pause is lifted by itself once CI on the default branch is green
 * again, whatever path set it: the initial regression, a revert whose own CI on main failed
 * (`revertStillRed`) and a revert that couldn't merge (`revertBlocked`). Only the first was
 * recognized, so the other two waits held the loop for a person although the cause was gone.
 */

/** The factory over a scripted store, inbox and GitHub, as `resumeWhenGreen` reads them. */
function env(mainChecks: ChecksState = "success") {
  const items = new Map<string, FactoryItem>();
  const inbox = new Map<string, InboxItem>();
  let loop = {
    projectId: "p-app",
    state: "paused",
    pausedReason: null,
    consecutiveFailures: 1,
  } as unknown as FactoryLoop;
  const project = {
    id: "p-app",
    kind: "github",
    github: { defaultBranch: "main" },
    autonomyMode: "software_factory",
    factoryLimits: {},
  } as unknown as Project;
  const ctx = {
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    store: {
      item: (id: string) => items.get(id),
      items: (_projectId: string, stages?: string[]) =>
        [...items.values()].filter((i) => !stages || stages.includes(i.stage)),
      updateItem: (id: string, change: (i: FactoryItem) => FactoryItem) => {
        const next = change(items.get(id) as FactoryItem);
        items.set(id, next);
        return next;
      },
      loopOrNew: () => loop,
      saveLoop: (next: FactoryLoop) => (loop = next),
    },
    inbox: {
      find: (id: string) => inbox.get(id),
      put: (item: InboxItem) => {
        inbox.set(item.id, item);
        return item;
      },
      close: (item: InboxItem, status: "resolved" | "dismissed", resolution: unknown) => {
        const next = { ...item, status, resolution } as InboxItem;
        inbox.set(item.id, next);
        return next;
      },
    },
    notify: () => {},
    projects: { get: () => project },
    github: {
      mainHead: async () => ({ sha: "abc1234def", checks: mainChecks, failed: [] }),
      failedChecks: async () => ["test"],
      comment: async () => {},
    },
    log: () => {},
  } as unknown as FactoryContext;
  const original = {
    id: "item-1",
    projectId: project.id,
    title: "Add a counter",
    source: "issue",
    stage: "reverted",
    mergeSha: "merge42",
    pr: { number: 42 },
    nudges: {},
    attempts: 1,
  } as unknown as FactoryItem;
  const revert = {
    id: "revert-1",
    projectId: project.id,
    title: 'Revert "Add a counter"',
    source: "revert",
    stage: "watching",
    mergeSha: "merge7",
    mergedAt: "2026-01-02T02:00:00.000Z",
    pr: { number: 7 },
    revertOf: original.id,
    nudges: {},
    attempts: 0,
  } as unknown as FactoryItem;
  items.set(original.id, original);
  items.set(revert.id, revert);
  return { ctx, project, items, inbox, loop: () => loop };
}

describe("a regression pause after the revert never lifts (issue #251)", () => {
  it("resumes once main is green after the initial regression pause", async () => {
    const e = env();
    // The revert was closed and a person fixed main forward: none is on its way any more.
    e.items.clear();
    e.ctx.store.saveLoop({
      ...e.loop(),
      pausedReason: `${regressionPausePrefix("main")}42; an agent is writing the revert PR`,
    });
    const loop = await resumeWhenGreen(e.ctx, e.project, e.loop());
    expect(loop.state).toBe("idle");
    expect(loop.pausedReason).toBeNull();
  });

  it("resumes once main is green after a revert whose CI on main was still red", async () => {
    const e = env();
    const paused = await revertStillRed(
      e.ctx,
      e.project,
      e.loop(),
      e.ctx.store.item("revert-1") as FactoryItem,
    );
    expect(paused.state).toBe("paused");
    expect(paused.pausedReason).toContain("still fails after the automatic revert");
    const loop = await resumeWhenGreen(e.ctx, e.project, paused);
    expect(loop.state).toBe("idle");
    expect(loop.pausedReason).toBeNull();
    expect(e.inbox.get("inbox:factory-regression:item-1")?.status).toBe("resolved");
  });

  it("resumes once main is green after a revert that couldn't merge", async () => {
    const e = env();
    const paused = await revertBlocked(
      e.ctx,
      e.project,
      e.loop(),
      e.ctx.store.item("revert-1") as FactoryItem,
      "CI is red on it too",
    );
    expect(paused.state).toBe("paused");
    expect(paused.pausedReason).toContain("the revert can't merge");
    const loop = await resumeWhenGreen(e.ctx, e.project, paused);
    expect(loop.state).toBe("idle");
    expect(loop.pausedReason).toBeNull();
    expect(e.inbox.get("inbox:factory-regression:item-1")?.status).toBe("resolved");
  });

  it.each(["3 failed merge checks or reverts in a row", "daily budget reached ($10.00 of $10.00)"])(
    "keeps a pause that isn't a regression (%s)",
    async (reason) => {
      const e = env();
      e.items.clear();
      e.ctx.store.saveLoop({ ...e.loop(), pausedReason: reason });
      const loop = await resumeWhenGreen(e.ctx, e.project, e.loop());
      expect(loop.state).toBe("paused");
      expect(loop.pausedReason).toBe(reason);
    },
  );
});

/**
 * Issue #267: a revert that lands resumes the loop inside `advanceInFlight`, before
 * `resumeWhenGreen` runs, so the sweep that settles every other regression never ran: with two
 * regressions, the other one's inbox item stayed open and its reverted work never went back to
 * its builder.
 */
describe("a landing revert resumes the loop for every regression (issue #267)", () => {
  type Env = ReturnType<typeof env>;

  function openInbox(e: Env, itemId: string): string {
    const id = `inbox:factory-regression:${itemId}`;
    e.inbox.set(id, {
      id,
      status: "open",
      kind: "run_failed",
      title: `Factory regression on main: ${itemId}`,
    } as unknown as InboxItem);
    return id;
  }

  /** A second regression whose revert is `stage` (merged, failed, ...), with its inbox open. */
  function secondRegression(e: Env, stage: string) {
    const original = {
      id: "item-2",
      projectId: "p-app",
      title: "Add a label",
      source: "issue",
      stage: "reverted",
      mergeSha: "merge43",
      pr: { number: 43 },
      nudges: {},
      attempts: 1,
    } as unknown as FactoryItem;
    const merged = stage === "merged";
    const revert = {
      id: "revert-2",
      projectId: "p-app",
      title: 'Revert "Add a label"',
      source: "revert",
      stage,
      mergeSha: merged ? "merge8" : null,
      pr: { number: 8, state: merged ? "merged" : "closed" },
      revertOf: original.id,
      nudges: {},
      attempts: 0,
    } as unknown as FactoryItem;
    e.items.set(original.id, original);
    e.items.set(revert.id, revert);
    return { original, inbox: openInbox(e, original.id) };
  }

  /** The loop paused on a regression, and revert-1 merged as `advanceWatching` marks it. */
  function paused(e: Env): FactoryItem {
    e.ctx.store.saveLoop({
      ...e.loop(),
      pausedReason: `${regressionPausePrefix("main")}43; an agent is writing the revert PR`,
    });
    e.ctx.store.updateItem("revert-1", (i) => ({ ...i, stage: "merged" }));
    return e.ctx.store.item("revert-1") as FactoryItem;
  }

  it("resolves another regression whose revert merged, and sends its work back once", () => {
    const e = env();
    const mine = openInbox(e, "item-1");
    const other = secondRegression(e, "merged");
    const landed = paused(e);
    const loop = revertLanded(e.ctx, e.project, e.loop(), landed);
    expect(loop.state).toBe("idle");
    expect(loop.pausedReason).toBeNull();
    expect(e.inbox.get(mine)?.status).toBe("resolved");
    expect(e.inbox.get(other.inbox)?.status).toBe("resolved");
    expect(e.items.get("item-2")?.nudges.after_revert_due).toBe("2026-01-02T03:04:05.000Z");
    // A later landing doesn't queue a second revise round.
    const again = {
      ...loop,
      state: "paused" as const,
      pausedReason: "CI on main failed after merging #44",
    };
    revertLanded(e.ctx, e.project, again, landed);
    expect(e.items.get("item-2")?.nudges.after_revert_due).toBe("2026-01-02T03:04:05.000Z");
  });

  it("closes another regression's inbox saying its revert didn't merge, and keeps its merge", () => {
    const e = env();
    openInbox(e, "item-1");
    const other = secondRegression(e, "failed");
    const landed = paused(e);
    const loop = revertLanded(e.ctx, e.project, e.loop(), landed);
    expect(loop.state).toBe("idle");
    const inbox = e.inbox.get(other.inbox);
    expect(inbox?.status).toBe("resolved");
    expect(JSON.stringify(inbox?.resolution)).toContain("didn't merge");
    expect(e.items.get("item-2")?.nudges.after_revert_due).toBeUndefined();
    expect(e.items.get("item-2")?.note).toContain("its merge stands");
  });

  it("still resumes for a single regression", () => {
    const e = env();
    const mine = openInbox(e, "item-1");
    const landed = paused(e);
    const loop = revertLanded(e.ctx, e.project, e.loop(), landed);
    expect(loop.state).toBe("idle");
    expect(e.inbox.get(mine)?.status).toBe("resolved");
    expect(e.items.get("item-1")?.nudges.after_revert_due).toBeDefined();
  });
});
