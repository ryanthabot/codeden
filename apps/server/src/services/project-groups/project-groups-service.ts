import { randomUUID } from "node:crypto";
import {
  type CreateProjectGroupRequest,
  type CrossProjectPlan,
  type CrossProjectPlanPart,
  type PlanCrossProjectRequest,
  ProjectGroup,
  SNAPSHOT_CROSS_PROJECT_PLANS_PER_GROUP,
  StartSessionRequest,
  type UpdateProjectGroupRequest,
} from "@codeden/contracts";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToCrossProjectPlan, rowToProjectGroup } from "../../db/rows";
import { crossProjectPlans, projectGroups } from "../../db/schema";
import type { EventStore } from "../../events/store";
import { badRequest, notFound } from "../errors";
import type { ProjectService } from "../projects/project-service";
import type { SessionService } from "../sessions/session-service";

export interface ProjectGroupsServiceDeps {
  db: Db;
  store: EventStore;
  projects: ProjectService;
  sessions: SessionService;
}

/** Plans oldest first, ids breaking ties (the order the snapshot and the group page use). */
const byAge = (a: CrossProjectPlan, b: CrossProjectPlan) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Project groups and the cross-project plans planned from them (control page). Groups are the
 * owner's organisation only: saving one never touches a project, its factory or its sessions,
 * and removing a member leaves all of its work and history as it was. A plan splits one brief
 * into one tracked part per project by starting a session there; each part follows its
 * session's lifecycle. Send once (#24) tracks its sends the same way and can replace this
 * tracking when it lands.
 */
export class ProjectGroupsService {
  constructor(private readonly deps: ProjectGroupsServiceDeps) {}

  /** Every group, oldest first. */
  list(): ProjectGroup[] {
    return this.deps.db
      .select()
      .from(projectGroups)
      .all()
      .map(rowToProjectGroup)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
  }

  get(id: string): ProjectGroup {
    const row = this.deps.db.select().from(projectGroups).where(eq(projectGroups.id, id)).get();
    if (!row) throw notFound(`No project group ${id}`, "project_group_not_found");
    return rowToProjectGroup(row);
  }

  create(req: CreateProjectGroupRequest): ProjectGroup {
    const now = new Date().toISOString();
    const group = ProjectGroup.parse({
      id: randomUUID(),
      name: req.name,
      projectIds: this.members(req.projectIds),
      createdAt: now,
      updatedAt: now,
    });
    this.deps.store.append([{ type: "projectGroup.saved", sessionId: null, payload: { group } }]);
    return group;
  }

  /** Rename the group, change its members, or both. Nothing in the projects changes. */
  update(id: string, patch: UpdateProjectGroupRequest): ProjectGroup {
    const current = this.get(id);
    const group: ProjectGroup = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.projectIds !== undefined
        ? { projectIds: this.members(patch.projectIds, current.projectIds) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this.deps.store.append([{ type: "projectGroup.saved", sessionId: null, payload: { group } }]);
    return group;
  }

  /** Delete the group only: its projects, their sessions and its plans stay. */
  delete(id: string): void {
    this.get(id);
    this.deps.store.append([
      { type: "projectGroup.deleted", sessionId: null, payload: { groupId: id } },
    ]);
  }

  /** Plans planned from a group (all of them when `groupId` is omitted), oldest first. */
  plans(groupId?: string): CrossProjectPlan[] {
    // An unknown or deleted group is a 404, not an empty list a client can't tell from a real one.
    if (groupId) this.get(groupId);
    const rows = groupId
      ? this.deps.db
          .select()
          .from(crossProjectPlans)
          .where(eq(crossProjectPlans.groupId, groupId))
          .all()
      : this.deps.db.select().from(crossProjectPlans).all();
    return rows.map(rowToCrossProjectPlan).sort(byAge);
  }

  /**
   * The plans the app snapshot carries: the newest `SNAPSHOT_CROSS_PROJECT_PLANS_PER_GROUP` of
   * each group, oldest first. A plan holds its whole brief and every part, so the snapshot stays
   * bounded however many plans the owner made; a group's older ones are loaded from
   * `plans(groupId)` when its page asks.
   */
  snapshotPlans(): CrossProjectPlan[] {
    const groupIds = this.deps.db
      .selectDistinct({ groupId: crossProjectPlans.groupId })
      .from(crossProjectPlans)
      .all();
    const rows = groupIds.flatMap(({ groupId }) =>
      this.deps.db
        .select()
        .from(crossProjectPlans)
        .where(eq(crossProjectPlans.groupId, groupId))
        .orderBy(desc(crossProjectPlans.createdAt), desc(crossProjectPlans.id))
        .limit(SNAPSHOT_CROSS_PROJECT_PLANS_PER_GROUP)
        .all(),
    );
    return rows.map(rowToCrossProjectPlan).sort(byAge);
  }

  /**
   * Plan one change across a group: the brief goes to one new agent session per active member
   * project. A start that matches running work queues behind it (never forces), so the part is
   * still tracked; an archived project, or one whose start fails, gets a part saying why and
   * the other projects carry on.
   */
  async plan(groupId: string, req: PlanCrossProjectRequest): Promise<CrossProjectPlan> {
    const group = this.get(groupId);
    if (group.projectIds.length === 0) {
      throw badRequest("The group has no projects to plan in", "empty_group");
    }
    const now = new Date().toISOString();
    const id = randomUUID();
    const title = (req.title ?? `Group plan: ${group.name}`).slice(0, 200);
    const parts: CrossProjectPlanPart[] = [];
    for (const projectId of group.projectIds) {
      parts.push(await this.startPart(id, projectId, req.brief, title, group.name));
    }
    const plan: CrossProjectPlan = {
      id,
      groupId,
      groupName: group.name,
      brief: req.brief,
      title: req.title ?? null,
      parts,
      createdAt: now,
      updatedAt: now,
    };
    this.deps.store.append([
      { type: "crossProjectPlan.created", sessionId: null, payload: { plan } },
    ]);
    return plan;
  }

  private async startPart(
    planId: string,
    projectId: string,
    brief: string,
    title: string,
    groupName: string,
  ): Promise<CrossProjectPlanPart> {
    const base = { projectId, updatedAt: new Date().toISOString() };
    let projectName = "Unavailable project";
    try {
      const project = this.deps.projects.get(projectId);
      projectName = project.name;
      if (project.archivedAt) {
        return {
          ...base,
          projectName,
          sessionId: null,
          start: "skipped",
          error: "The project is archived",
        };
      }
    } catch {
      return {
        ...base,
        projectName,
        sessionId: null,
        start: "skipped",
        error: "Project not found",
      };
    }
    try {
      const res = await this.deps.sessions.start(
        StartSessionRequest.parse({
          projectId,
          role: "agent",
          startedBy: { kind: "user" },
          title,
          purpose: `Cross-project plan: ${groupName}`.slice(0, 300),
          workKey: `group-plan:${planId}`,
          input: { text: brief, attachments: [] },
          // Queue behind overlapping work instead of forcing or dropping the part.
          conflict: { resolution: "wait" },
        }),
      );
      switch (res.status) {
        case "started":
          return { ...base, projectName, sessionId: res.sessionId, start: "started", error: null };
        case "queued":
          return { ...base, projectName, sessionId: res.sessionId, start: "queued", error: null };
        case "joined":
          return { ...base, projectName, sessionId: res.sessionId, start: "joined", error: null };
        case "skipped":
          return {
            ...base,
            projectName,
            sessionId: null,
            start: "skipped",
            error: "Start skipped",
          };
        case "conflict":
          return {
            ...base,
            projectName,
            sessionId: null,
            start: "conflict",
            error: `Matched running work: ${res.existing.map((e) => e.id).join(", ")}`,
          };
      }
    } catch (error) {
      return {
        ...base,
        projectName,
        sessionId: null,
        start: "failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Members as given, deduplicated, each an active project. A project already in the group
   * stays allowed when it was archived since (a rename must not fail on it); only new ones
   * must be active.
   */
  private members(ids: string[], current: readonly string[] = []): string[] {
    const unique = [...new Set(ids)];
    const kept = new Set(current);
    for (const id of unique) {
      if (kept.has(id)) continue;
      const project = this.deps.projects.get(id);
      if (project.archivedAt) {
        throw badRequest(`${project.name} is archived`, "project_archived");
      }
    }
    return unique;
  }
}
