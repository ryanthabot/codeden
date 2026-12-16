import { z } from "zod";
import { Id, Timestamp } from "../common";
import { type InboxItem, inboxWaitsOnYou } from "./inbox";
import type { Project } from "./project";
import type { Session } from "./session";

/**
 * A named set of projects the owner keeps together, for the control page. Groups are the
 * owner's organisation only: they change nothing about how a project's factory or sessions
 * run, and a project can be in several groups (or none). Removing a project from a group
 * touches nothing in it.
 */
export const ProjectGroup = z.object({
  id: Id,
  name: z.string().min(1).max(100),
  /** Members, in the order the owner arranged them. */
  projectIds: z.array(Id),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type ProjectGroup = z.infer<typeof ProjectGroup>;

/**
 * One project's live state inside a group, read from the app snapshot so the owner sees what
 * needs them across the group without opening each project.
 */
export const ProjectGroupProjectView = z.object({
  projectId: Id,
  name: z.string(),
  /** The project isn't in the snapshot any more (archived), or was never found. */
  archived: z.boolean(),
  /** Agent sessions working or about to (starting, running, queued). */
  running: z.int().nonnegative(),
  /** Sessions blocked on the user: an approval or a question. */
  waiting: z.int().nonnegative(),
  /** Open inbox items that wait on the user. */
  needsYou: z.int().nonnegative(),
  /** Every session of the project that isn't archived. */
  sessions: z.int().nonnegative(),
});
export type ProjectGroupProjectView = z.infer<typeof ProjectGroupProjectView>;

/**
 * The group's members with their live counts. Members missing from `projects` (archived ones
 * leave the snapshot) still get a row, marked archived, so the owner can remove them.
 */
export function projectGroupView(
  group: Pick<ProjectGroup, "projectIds">,
  projects: readonly Pick<Project, "id" | "name" | "archivedAt">[],
  sessions: readonly Pick<Session, "projectId" | "status" | "archivedAt">[],
  inbox: readonly Pick<InboxItem, "projectId" | "status" | "kind" | "priority" | "notify">[],
): ProjectGroupProjectView[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  return group.projectIds.map((projectId) => {
    const project = byId.get(projectId);
    const mine = sessions.filter((s) => s.projectId === projectId && !s.archivedAt);
    const waiting = mine.filter((s) => s.status === "waiting").length;
    const running = mine.filter(
      (s) => s.status === "starting" || s.status === "running" || s.status === "queued",
    ).length;
    const needsYou = inbox.filter(
      (i) => i.projectId === projectId && i.status === "open" && inboxWaitsOnYou(i),
    ).length;
    return {
      projectId,
      name: project?.name ?? "Archived project",
      archived: !project || project.archivedAt !== null,
      running,
      waiting,
      needsYou,
      sessions: mine.length,
    };
  });
}

/** How a cross-project plan part was started: the outcome of its session start. */
export const CrossProjectPlanStart = z.enum([
  "started",
  "queued",
  "joined",
  "conflict",
  "skipped",
  "failed",
]);
export type CrossProjectPlanStart = z.infer<typeof CrossProjectPlanStart>;

/**
 * One project's part of a cross-project plan: the session it started (or joined), and how the
 * start went. The brief itself lives once on the plan, not in every part.
 */
export const CrossProjectPlanPart = z.object({
  projectId: Id,
  projectName: z.string(),
  /** The part's session; null when the start was skipped, matched a conflict or failed. */
  sessionId: Id.nullable(),
  start: CrossProjectPlanStart,
  /** Why a part wasn't started (skipped, conflict, failed), in plain words. */
  error: z.string().nullable(),
  updatedAt: Timestamp,
});
export type CrossProjectPlanPart = z.infer<typeof CrossProjectPlanPart>;

/**
 * One brief planned across a group: a part per project, each tracked by the session it
 * started. Send once (#24) tracks its sends the same way; when its tracking lands the parts can
 * adopt it.
 */
export const CrossProjectPlan = z.object({
  id: Id,
  /** The group it was planned from; it may be gone later, so `groupName` is kept too. */
  groupId: Id,
  groupName: z.string(),
  brief: z.string().min(1),
  title: z.string().nullable(),
  parts: z.array(CrossProjectPlanPart),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type CrossProjectPlan = z.infer<typeof CrossProjectPlan>;

/** What a part shows now: its start outcome, then its session's live lifecycle. */
export const PlanPartState = z.enum([
  "conflict",
  "skipped",
  "error",
  "planned",
  "queued",
  "starting",
  "working",
  "waiting",
  "idle",
  "interrupted",
  "done",
  "failed",
  "stopped",
]);
export type PlanPartState = z.infer<typeof PlanPartState>;

/**
 * Follow a part: a start that didn't make a session keeps its outcome (conflict, skipped,
 * error); otherwise the session's status decides, and a part whose session isn't loaded yet is
 * `planned`.
 */
export function planPartState(
  part: Pick<CrossProjectPlanPart, "start" | "sessionId">,
  session?: Pick<Session, "status"> | null,
): PlanPartState {
  switch (part.start) {
    case "conflict":
      return "conflict";
    case "skipped":
      return "skipped";
    case "failed":
      return "error";
    default:
      break;
  }
  if (!part.sessionId || !session) return "planned";
  switch (session.status) {
    case "created":
    case "queued":
      return "queued";
    case "starting":
      return "starting";
    case "running":
      return "working";
    case "waiting":
      return "waiting";
    case "idle":
      return "idle";
    case "interrupted":
      return "interrupted";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
  }
}

/** A part is over once its session reached a terminal state (or it never started). */
export function planPartFinished(state: PlanPartState): boolean {
  return (
    state === "done" ||
    state === "failed" ||
    state === "stopped" ||
    state === "conflict" ||
    state === "skipped" ||
    state === "error"
  );
}

/** Whether every part of a plan is over. */
export function planFinished(
  plan: Pick<CrossProjectPlan, "parts">,
  sessions: readonly Pick<Session, "id" | "status">[],
): boolean {
  if (plan.parts.length === 0) return false;
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return plan.parts.every((part) =>
    planPartFinished(planPartState(part, part.sessionId ? byId.get(part.sessionId) : undefined)),
  );
}
