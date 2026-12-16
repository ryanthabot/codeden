import { InboxItem, type SessionStatus, type StartedBy } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import {
  buildControlSummary,
  type ControlConflict,
  type ControlFactoryFacts,
  type ControlInputs,
  type ControlPr,
  type ControlSession,
} from "../src/services/control/summary";
import { localDay } from "../src/services/factory/policy";

const TS = "2026-12-14T10:00:00.000Z";
const DAY = localDay(new Date(TS));
const YESTERDAY = new Date(Date.parse(TS) - 24 * 60 * 60 * 1000).toISOString();

const projects = [
  { id: "p1", name: "Shop" },
  { id: "p2", name: "Docs" },
];

const facts = (over: Partial<ControlFactoryFacts> = {}): ControlFactoryFacts => ({
  items: [],
  needsYou: [],
  loop: { state: "idle", pausedReason: null },
  pausedItemOpen: false,
  ...over,
});

const inbox = (over: Partial<InboxItem> & Pick<InboxItem, "id" | "kind" | "title">): InboxItem =>
  InboxItem.parse({
    status: "open",
    body: null,
    projectId: "p1",
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    createdAt: TS,
    updatedAt: TS,
    resolvedAt: null,
    resolution: null,
    ...over,
  });

const session = (over: Partial<ControlSession> = {}): ControlSession => ({
  id: "s1",
  projectId: "p1",
  role: "agent",
  title: "Build it",
  purpose: "Build it",
  status: "completed" as SessionStatus,
  startedBy: { kind: "user" } as StartedBy,
  pr: null,
  issue: null,
  result: null,
  progress: null,
  archivedAt: null,
  ...over,
});

const pr = (over: Partial<ControlPr> = {}): ControlPr => ({
  projectId: "p1",
  number: 1,
  title: "A pull request",
  url: "https://github.com/acme/shop/pull/1",
  state: "merged",
  sessionId: null,
  mergedAt: TS,
  checks: { state: "success", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
  ...over,
});

const conflict = (over: Partial<ControlConflict> = {}): ControlConflict => ({
  id: "conflict:1",
  projectId: "p1",
  status: "open",
  purpose: "Fix the login",
  createdAt: TS,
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

describe("control page daily summary", () => {
  it("lists today's merges per source, keeps reverted ones, and skips old or factory PRs", () => {
    const summary = build({
      factory: (id) =>
        id === "p1"
          ? facts({
              items: [
                {
                  id: "fi_1",
                  title: "Gift cards",
                  mergedAt: TS,
                  reverted: false,
                  pr: { number: 12, url: "https://github.com/acme/shop/pull/12", state: "merged" },
                  issue: null,
                  sessionId: "fs1",
                  stage: "merged",
                  note: null,
                  mergeSha: "abc1234",
                  checks: [],
                },
                {
                  id: "fi_2",
                  title: "Search box",
                  mergedAt: TS,
                  reverted: true,
                  pr: { number: 13, url: "https://github.com/acme/shop/pull/13", state: "merged" },
                  issue: null,
                  sessionId: "fs2",
                  stage: "reverted",
                  note: "Reverted after CI failed",
                  mergeSha: "def5678",
                  checks: [],
                },
                {
                  id: "fi_3",
                  title: "Old news",
                  mergedAt: YESTERDAY,
                  reverted: false,
                  pr: null,
                  issue: null,
                  sessionId: null,
                  stage: "merged",
                  note: null,
                  mergeSha: null,
                  checks: [],
                },
              ],
            })
          : facts(),
      sessions: [
        session({ id: "mine", startedBy: { kind: "user" } }),
        session({ id: "factory", startedBy: { kind: "pm", id: "factory" } }),
      ],
      prs: [
        pr({ number: 20, title: "Footer fix", sessionId: "mine" }),
        pr({ number: 21, title: "Factory PR", sessionId: "factory" }),
        pr({ number: 12, title: "Gift cards again", sessionId: "mine" }),
        pr({ number: 22, title: "Yesterday's", sessionId: "mine", mergedAt: YESTERDAY }),
      ],
    });
    const shop = summary.projects.find((p) => p.projectId === "p1");
    expect(shop?.wentLive.map((w) => [w.title, w.source, w.reverted])).toEqual([
      ["Gift cards", "factory", false],
      ["Search box", "factory", true],
      ["Footer fix", "session", false],
    ]);
    // A quiet project is left out, and every section is present on the one shown.
    expect(summary.projects).toHaveLength(1);
    expect(shop?.stuck).toEqual([]);
    expect(shop?.needsAnswer).toEqual([]);
  });

  it("keys the factory dedupe on project and number: another project's PR #12 still goes live", () => {
    const summary = build({
      factory: (id) =>
        id === "p1"
          ? facts({
              items: [
                {
                  id: "fi_1",
                  title: "Gift cards",
                  mergedAt: TS,
                  reverted: false,
                  pr: { number: 12, url: "https://github.com/acme/shop/pull/12", state: "merged" },
                  issue: null,
                  sessionId: "fs1",
                  stage: "merged",
                  note: null,
                  mergeSha: "abc1234",
                  checks: [],
                },
              ],
            })
          : facts(),
      sessions: [
        session({ id: "same", startedBy: { kind: "user" } }),
        session({ id: "other", projectId: "p2", startedBy: { kind: "user" } }),
      ],
      prs: [
        // The factory's own PR #12, also linked to a session: listed once.
        pr({ projectId: "p1", number: 12, title: "Gift cards again", sessionId: "same" }),
        // Another repository's PR #12: a different PR that merged the same day.
        pr({
          projectId: "p2",
          number: 12,
          title: "Docs fix",
          url: "https://github.com/acme/docs/pull/12",
          sessionId: "other",
        }),
      ],
    });
    const shop = summary.projects.find((p) => p.projectId === "p1");
    const docs = summary.projects.find((p) => p.projectId === "p2");
    expect(shop?.wentLive.map((w) => [w.source, w.title])).toEqual([["factory", "Gift cards"]]);
    expect(docs?.wentLive.map((w) => [w.source, w.title])).toEqual([["session", "Docs fix"]]);
  });

  it("needs an answer is exactly the inbox rule plus open conflicts, each once", () => {
    const summary = build({
      inbox: [
        inbox({ id: "inbox:q", kind: "question", title: "Which database?" }),
        inbox({ id: "inbox:ap", kind: "approval", title: "Allow the deploy" }),
        inbox({ id: "inbox:pr", kind: "pr_review", title: "PR ready" }),
        inbox({ id: "inbox:fail", kind: "run_failed", title: "Run failed", notify: "failure" }),
        inbox({
          id: "inbox:high",
          kind: "message",
          title: "Regression on main",
          priority: "high",
          notify: "failure",
        }),
        inbox({
          id: "inbox:digest",
          kind: "automation_result",
          title: "Digest",
          notify: "factory",
        }),
        // A conflict is in the inbox and in the conflicts table: listed once.
        inbox({ id: "conflict:1", kind: "conflict", title: "Already running: Fix the login" }),
        // No project: the workspace's own entry.
        inbox({ id: "inbox:ws", kind: "approval", title: "Allow network", projectId: null }),
      ],
      conflicts: [
        conflict(),
        conflict({ id: "conflict:2", purpose: "Write the docs", projectId: "p2" }),
        conflict({ id: "conflict:3", status: "resolved" }),
      ],
    });
    const ids = summary.projects.flatMap((p) => p.needsAnswer.map((a) => a.inboxItemId));
    expect(ids.sort()).toEqual(
      ["inbox:q", "inbox:ap", "inbox:high", "conflict:1", "conflict:2", "inbox:ws"].sort(),
    );
    expect(summary.projects.at(-1)?.projectName).toBe("Workspace");
  });

  it("lists what is stuck with a plain reason and never twice", () => {
    const summary = build({
      factory: (id) =>
        id === "p1"
          ? facts({
              loop: { state: "paused", pausedReason: "Daily budget spent" },
              needsYou: [
                {
                  itemId: "fi_1",
                  title: "Escalated work",
                  need: "Review and merge PR #7",
                  reason: "Protected area: auth/",
                  pr: { number: 7, url: "https://github.com/acme/shop/pull/7", state: "open" },
                  issue: null,
                  sessionId: "s7",
                  // Its inbox item needs an answer, so it is listed there only.
                  inboxIds: ["inbox:escalated"],
                },
                {
                  itemId: "fi_2",
                  title: "Failed work",
                  need: "Retry or dismiss: stopped without a pull request",
                  reason: "merge checks failed",
                  pr: null,
                  issue: null,
                  sessionId: "s8",
                  inboxIds: ["inbox:ready"],
                },
              ],
            })
          : facts({
              loop: { state: "paused", pausedReason: "Provider signed out" },
              pausedItemOpen: true,
            }),
      inbox: [
        inbox({
          id: "inbox:escalated",
          kind: "run_failed",
          title: "Escalated work",
          priority: "high",
          notify: "failure",
        }),
        inbox({ id: "inbox:ready", kind: "pr_review", title: "PR #9 ready", sessionId: "s9" }),
        inbox({ id: "inbox:pr2", kind: "pr_review", title: "PR #10 ready", sessionId: "s9" }),
        inbox({ id: "inbox:q5", kind: "question", title: "Which database?", sessionId: "s5" }),
        inbox({
          id: "inbox:run",
          kind: "run_failed",
          title: "Run failed: docs",
          projectId: "p2",
          sessionId: "s2",
          body: "The provider signed out\nsecond line",
        }),
        inbox({
          id: "inbox:factory-run",
          kind: "run_failed",
          title: "Run failed: factory",
          notify: "factory",
          sessionId: "s3",
        }),
      ],
      sessions: [
        session({ id: "s9", title: "Open PR", status: "waiting" }),
        // Its question needs an answer: the session is not also listed as stuck.
        session({ id: "s5", title: "Asked then failed", status: "failed" }),
        session({ id: "s2", projectId: "p2", title: "Docs run", status: "failed" }),
        session({
          id: "s4",
          projectId: "p2",
          title: "Forgot a PR",
          status: "failed",
          result: { outcome: "failed", summary: "Tests failed", at: TS },
        }),
      ],
    });
    const shop = summary.projects.find((p) => p.projectId === "p1");
    const docs = summary.projects.find((p) => p.projectId === "p2");
    expect(shop?.stuck.map((s) => [s.source, s.title, s.reason])).toEqual([
      [
        "factory",
        "Failed work",
        "Retry or dismiss: stopped without a pull request: merge checks failed",
      ],
      ["loop", "Shop: factory paused", "Daily budget spent"],
      ["session", "PR #10 ready", "Ready for review"],
    ]);
    expect(docs?.stuck.map((s) => [s.source, s.title, s.reason])).toEqual([
      ["session", "Run failed: docs", "The provider signed out"],
      ["session", "Forgot a PR", "Tests failed"],
    ]);
    // The paused loop with an open inbox item is not repeated.
    expect(docs?.stuck.some((s) => s.source === "loop")).toBe(false);
  });

  it("shows nothing explicitly: a project with no activity is left out, a quiet day is empty", () => {
    expect(build().projects).toEqual([]);
    const onlyMerged = build({
      factory: () =>
        facts({
          items: [
            {
              id: "fi_1",
              title: "Shipped",
              mergedAt: TS,
              reverted: false,
              pr: null,
              issue: null,
              sessionId: null,
              stage: "merged",
              note: null,
              mergeSha: null,
              checks: [],
            },
          ],
        }),
    });
    expect(onlyMerged.projects[0]).toMatchObject({
      projectId: "p1",
      stuck: [],
      needsAnswer: [],
    });
  });
});
