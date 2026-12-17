import { describe, expect, it } from "vitest";
import { ControlProject, ControlProof, ControlSummary, ControlWentLive } from "../src";
import { ts } from "./fixtures";

const proof = {
  merged: true,
  mergedAt: ts,
  mergeSha: "abc1234",
  live: "live" as const,
  liveDetail: "CI on the default branch passed after it",
  checks: [
    { name: "ci", label: "CI", state: "pass" as const, detail: null, url: null },
    {
      name: "ui_evidence",
      label: "Screenshots",
      state: "skipped" as const,
      detail: "No UI change",
      url: null,
    },
  ],
  evidence: [
    {
      kind: "checks" as const,
      label: "PR #12 checks",
      url: "https://github.com/acme/shop/pull/12",
    },
  ],
  notChecked: ["Screenshots: skipped - No UI change"],
};

const summary = {
  day: "2026-12-14",
  generatedAt: ts,
  projects: [
    {
      projectId: "p1",
      projectName: "Shop",
      wentLive: [
        {
          source: "factory" as const,
          title: "Gift cards at checkout",
          itemId: "fi_1",
          sessionId: "s1",
          pr: { number: 12, url: "https://github.com/acme/shop/pull/12", state: "merged" as const },
          issue: { number: 8, url: "https://github.com/acme/shop/issues/8" },
          reverted: false,
          at: ts,
          proof,
        },
        {
          source: "session" as const,
          title: "Fix the footer",
          at: ts,
          proof: {
            ...proof,
            live: "not_checked" as const,
            liveDetail: "CI on the default branch after the merge is not watched",
            mergeSha: null,
          },
        },
      ],
      stuck: [
        {
          source: "factory" as const,
          title: "Add search",
          reason: "Retry: stopped after 2 revise rounds: merge checks failed",
          itemId: "fi_2",
        },
        { source: "loop" as const, title: "Shop: factory paused", reason: "Daily budget spent" },
      ],
      needsAnswer: [
        {
          inboxItemId: "inbox:1",
          kind: "question" as const,
          title: "Which database?",
          reason: "The agent asks which database to use",
        },
      ],
    },
  ],
};

describe("control summary contracts", () => {
  it("round-trips the daily summary and fills the optional links", () => {
    const once = ControlSummary.parse(summary);
    expect(ControlSummary.parse(JSON.parse(JSON.stringify(once)))).toEqual(once);
    const session = once.projects[0]?.wentLive[1];
    expect(session).toMatchObject({ itemId: null, pr: null, issue: null, reverted: false });
    // Every section is present, empty or not.
    const quiet = ControlProject.parse({ projectId: null, projectName: "Workspace" });
    expect(quiet).toEqual({
      projectId: null,
      projectName: "Workspace",
      wentLive: [],
      stuck: [],
      needsAnswer: [],
    });
  });

  it("keeps merged and live apart, and requires the proof", () => {
    const merged = ControlProof.parse({
      merged: true,
      live: "not_yet",
      liveDetail: "CI on the default branch is still running",
    });
    expect(merged).toMatchObject({
      merged: true,
      live: "not_yet",
      checks: [],
      evidence: [],
      notChecked: [],
    });
    expect(
      ControlProof.safeParse({ merged: true, live: "went-live", liveDetail: "..." }).success,
    ).toBe(false);
    // No proof is not an implicit pass: a finished entry must carry one.
    expect(ControlWentLive.safeParse({ source: "factory", title: "No proof" }).success).toBe(false);
  });

  it("refuses a needs-answer entry without its inbox item", () => {
    expect(
      ControlSummary.safeParse({
        day: "2026-12-14",
        generatedAt: ts,
        projects: [
          {
            projectId: "p1",
            projectName: "Shop",
            needsAnswer: [{ kind: "approval", title: "Allow the deploy" }],
          },
        ],
      }).success,
    ).toBe(false);
  });
});
