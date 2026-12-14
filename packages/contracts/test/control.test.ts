import { describe, expect, it } from "vitest";
import { ControlProject, ControlSummary } from "../src";
import { ts } from "./fixtures";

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
        },
        {
          source: "session" as const,
          title: "Fix the footer",
          at: ts,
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
