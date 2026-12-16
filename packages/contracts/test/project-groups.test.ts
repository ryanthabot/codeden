import { describe, expect, it } from "vitest";
import {
  CreateProjectGroupRequest,
  CrossProjectPlan,
  type CrossProjectPlanPart,
  EventEnvelope,
  PlanCrossProjectRequest,
  ProjectGroup,
  planFinished,
  planPartState,
  projectGroupView,
  UpdateProjectGroupRequest,
} from "../src";

const ts = "2026-12-14T10:00:00.000Z";

const part = (over: Partial<CrossProjectPlanPart> = {}): CrossProjectPlanPart => ({
  projectId: "p1",
  projectName: "One",
  sessionId: "s1",
  start: "started",
  error: null,
  updatedAt: ts,
  ...over,
});

describe("project group contracts", () => {
  it("round-trips a group and its API requests", () => {
    const group = ProjectGroup.parse({
      id: "g1",
      name: "Client work",
      projectIds: ["p1", "p2"],
      createdAt: ts,
      updatedAt: ts,
    });
    expect(ProjectGroup.parse(JSON.parse(JSON.stringify(group)))).toEqual(group);
    expect(CreateProjectGroupRequest.parse({ name: " Client work " })).toEqual({
      name: "Client work",
      projectIds: [],
    });
    expect(UpdateProjectGroupRequest.parse({ projectIds: ["p2"] })).toEqual({
      projectIds: ["p2"],
    });
    expect(() => UpdateProjectGroupRequest.parse({})).toThrow();
    expect(() => ProjectGroup.parse({ ...group, name: "" })).toThrow();
  });

  it("counts running, waiting and needs-you per member without opening the project", () => {
    const view = projectGroupView(
      { projectIds: ["p1", "p2", "gone"] },
      [
        { id: "p1", name: "One", archivedAt: null },
        { id: "p2", name: "Two", archivedAt: ts },
      ],
      [
        { projectId: "p1", status: "running", archivedAt: null },
        { projectId: "p1", status: "starting", archivedAt: null },
        { projectId: "p1", status: "waiting", archivedAt: null },
        { projectId: "p1", status: "completed", archivedAt: null },
        { projectId: "p1", status: "running", archivedAt: ts },
        { projectId: "p2", status: "idle", archivedAt: null },
      ],
      [
        {
          projectId: "p1",
          status: "open",
          kind: "approval",
          priority: "normal",
          notify: "needs_you",
        },
        { projectId: "p1", status: "open", kind: "message", priority: "normal", notify: "factory" },
        {
          projectId: "p1",
          status: "resolved",
          kind: "question",
          priority: "high",
          notify: "needs_you",
        },
        {
          projectId: "p2",
          status: "open",
          kind: "run_failed",
          priority: "high",
          notify: "failure",
        },
      ],
    );
    expect(
      view.map((p) => [p.projectId, p.archived, p.running, p.waiting, p.needsYou, p.sessions]),
    ).toEqual([
      ["p1", false, 2, 1, 1, 4],
      ["p2", true, 0, 0, 1, 1],
      ["gone", true, 0, 0, 0, 0],
    ]);
  });

  it("round-trips a cross-project plan and follows each part by its session", () => {
    const plan = CrossProjectPlan.parse({
      id: "pl1",
      groupId: "g1",
      groupName: "Client work",
      brief: "Move every project to the new auth library",
      title: "Auth migration",
      parts: [
        part(),
        part({ projectId: "p2", sessionId: "s2", start: "queued" }),
        part({ projectId: "p3", sessionId: null, start: "conflict", error: "Busy with s9" }),
        part({ projectId: "p4", sessionId: null, start: "skipped", error: "Project is archived" }),
        part({ projectId: "p5", sessionId: null, start: "failed", error: "Worktree limit" }),
      ],
      createdAt: ts,
      updatedAt: ts,
    });
    expect(CrossProjectPlan.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
    expect(PlanCrossProjectRequest.parse({ brief: " Do it " }).brief).toBe("Do it");
    expect(() => PlanCrossProjectRequest.parse({ brief: "  " })).toThrow();

    // A start that made no session keeps its outcome.
    expect(planPartState(part({ start: "conflict" }))).toBe("conflict");
    expect(planPartState(part({ start: "skipped" }))).toBe("skipped");
    expect(planPartState(part({ start: "failed" }))).toBe("error");
    // Otherwise the session's live status decides.
    expect(planPartState(part({ sessionId: null }))).toBe("planned");
    expect(planPartState(part())).toBe("planned");
    expect(planPartState(part(), { status: "queued" })).toBe("queued");
    expect(planPartState(part(), { status: "running" })).toBe("working");
    expect(planPartState(part(), { status: "waiting" })).toBe("waiting");
    expect(planPartState(part(), { status: "completed" })).toBe("done");
    expect(planPartState(part(), { status: "failed" })).toBe("failed");
    expect(planPartState(part(), { status: "stopped" })).toBe("stopped");

    expect(planFinished(plan, [])).toBe(false);
    const all: Array<{ id: string; status: "completed" }> = ["s1", "s2"].map((id) => ({
      id,
      status: "completed",
    }));
    expect(planFinished({ parts: [part(), part({ projectId: "p2", sessionId: "s2" })] }, all)).toBe(
      true,
    );
    expect(planFinished({ parts: [] }, all)).toBe(false);
  });

  it("carries the group and plan events in the event log", () => {
    const group = ProjectGroup.parse({
      id: "g1",
      name: "Client work",
      projectIds: [],
      createdAt: ts,
      updatedAt: ts,
    });
    const saved = EventEnvelope.parse({
      seq: 1,
      sessionId: null,
      ts,
      type: "projectGroup.saved",
      payload: { group },
    });
    expect(saved.type).toBe("projectGroup.saved");
    const deleted = EventEnvelope.parse({
      seq: 2,
      sessionId: null,
      ts,
      type: "projectGroup.deleted",
      payload: { groupId: "g1" },
    });
    expect(deleted.type).toBe("projectGroup.deleted");
  });
});
