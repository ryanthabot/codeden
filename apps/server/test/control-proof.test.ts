import type { MergeCheck } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import {
  buildControlSummary,
  type ControlFactoryFacts,
  type ControlFactoryItem,
  type ControlInputs,
  type ControlPr,
} from "../src/services/control/summary";
import { localDay } from "../src/services/factory/policy";

const TS = "2026-12-14T10:00:00.000Z";
const DAY = localDay(new Date(TS));

const projects = [{ id: "p1", name: "Shop" }];

const facts = (over: Partial<ControlFactoryFacts> = {}): ControlFactoryFacts => ({
  items: [],
  needsYou: [],
  loop: { state: "idle", pausedReason: null },
  pausedItemOpen: false,
  ...over,
});

function build(over: Partial<ControlInputs> = {}) {
  return buildControlSummary({
    day: DAY,
    now: new Date(TS),
    projects,
    factory: () => facts(),
    inbox: [],
    conflicts: [],
    sessions: [],
    prs: [],
    ...over,
  });
}

const check = (over: Partial<MergeCheck> = {}): MergeCheck => ({
  name: "ci",
  state: "pass",
  detail: null,
  escalate: false,
  at: TS,
  ...over,
});

const mergedItem = (over: Partial<ControlFactoryItem> = {}): ControlFactoryItem => ({
  id: "fi_1",
  title: "Gift cards",
  mergedAt: TS,
  reverted: false,
  pr: { number: 12, url: "https://github.com/acme/shop/pull/12", state: "merged" },
  issue: null,
  sessionId: null,
  stage: "watching",
  note: null,
  mergeSha: "abc1234",
  checks: [],
  ...over,
});

const summaryPr = (over: Partial<ControlPr> = {}): ControlPr => ({
  projectId: "p1",
  number: 20,
  title: "Footer fix",
  url: "https://github.com/acme/shop/pull/20",
  state: "merged",
  sessionId: "s1",
  mergedAt: TS,
  checks: {
    state: "pending",
    total: 1,
    passed: 0,
    failed: 0,
    pending: 1,
    checks: [{ name: "build", status: "in_progress", conclusion: null, url: null }],
  },
  ...over,
});

const entryOf = (summary: ReturnType<typeof build>) => summary.projects[0]?.wentLive[0];

describe("control page proof", () => {
  it("does not read a merged PR whose CI on the default branch is still running as live", () => {
    const entry = entryOf(build({ factory: () => facts({ items: [mergedItem()] }) }));
    // It merged, and that much can be said: but CI on main was still running, so it is not live.
    expect(entry?.proof.merged).toBe(true);
    expect(entry?.proof.live).toBe("not_yet");
    expect(entry?.proof.liveDetail).toMatch(/still running/i);
    expect(entry?.proof.notChecked).toContain("CI on the default branch after the merge");
  });

  it("is live only when CI on the default branch passed after the merge", () => {
    const entry = entryOf(
      build({
        factory: () => facts({ items: [mergedItem({ stage: "merged", note: null })] }),
      }),
    );
    expect(entry?.proof.live).toBe("live");
    expect(entry?.proof.notChecked).not.toContain("CI on the default branch after the merge");
  });

  it("keeps a reverted or failed merge as merged but not live", () => {
    const reverted = entryOf(
      build({
        factory: () =>
          facts({
            items: [mergedItem({ reverted: true, stage: "reverted", note: "Reverted" })],
          }),
      }),
    );
    expect(reverted?.proof.merged).toBe(true);
    expect(reverted?.proof.live).toBe("not_live");
    const failed = entryOf(
      build({
        factory: () =>
          facts({
            items: [
              mergedItem({
                stage: "merged",
                note: "CI on main failed, but #11 merged before it, broke it and is being reverted, so this one is not",
              }),
            ],
          }),
      }),
    );
    expect(failed?.proof.live).not.toBe("live");
  });

  it("lists skipped checks as not checked, never as passed", () => {
    const entry = entryOf(
      build({
        factory: () =>
          facts({
            items: [
              mergedItem({
                checks: [
                  check({ name: "ci", state: "pass" }),
                  check({ name: "ui_evidence", state: "skipped", detail: "No UI change" }),
                  check({ name: "test_results", state: "pending" }),
                ],
              }),
            ],
          }),
      }),
    );
    expect(entry?.proof.checks.map((c) => [c.name, c.state])).toEqual([
      ["ci", "pass"],
      ["ui_evidence", "skipped"],
      ["test_results", "pending"],
    ]);
    expect(entry?.proof.notChecked).toContain("Screenshots: skipped - No UI change");
    expect(entry?.proof.notChecked).toContain("Test results: still running");
  });

  it("says plainly when there is no pull request or evidence", () => {
    const entry = entryOf(
      build({
        factory: () => facts({ items: [mergedItem({ pr: null, checks: [] })] }),
      }),
    );
    expect(entry?.proof.evidence).toEqual([]);
    expect(entry?.proof.notChecked).toContain("Pull request: none");
    expect(entry?.proof.notChecked).toContain("Merge checks: none recorded");
  });

  it("never reads a session's merged PR as live: nobody watched the default branch", () => {
    const entry = entryOf(build({ prs: [summaryPr()] }));
    expect(entry?.source).toBe("session");
    expect(entry?.proof.merged).toBe(true);
    expect(entry?.proof.live).toBe("not_checked");
    expect(entry?.proof.checks[0]).toMatchObject({ name: "build", state: "pending" });
  });
});
