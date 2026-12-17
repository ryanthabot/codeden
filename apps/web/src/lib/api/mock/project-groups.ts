import type {
  CrossProjectPlan,
  CrossProjectPlanPart,
  ProjectGroup,
  StartSessionRequestInit,
  StartSessionResponse,
} from "@codeden/contracts";
import type { CodeDenClient } from "../client";
import { ApiRequestError } from "../http";
import { uid } from "./live";
import type { MockWorld } from "./world";

type MockProjectGroupApi = Pick<
  CodeDenClient,
  | "createProjectGroup"
  | "updateProjectGroup"
  | "deleteProjectGroup"
  | "planCrossProject"
  | "getProjectGroupPlans"
>;

const delay = <T>(value: T, ms = 120): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

/** Project groups and cross-project plans in the mock, over the demo projects. */
export function mockProjectGroupApi(
  world: MockWorld,
  startSession: (input: StartSessionRequestInit) => Promise<StartSessionResponse>,
): MockProjectGroupApi {
  const find = (id: string): ProjectGroup => {
    const group = world.snapshot.projectGroups.find((g) => g.id === id);
    if (!group) throw new ApiRequestError(404, "project_group_not_found", `No project group ${id}`);
    return group;
  };
  const save = (group: ProjectGroup) =>
    world.emitDomain({ type: "projectGroup.saved", sessionId: null, payload: { group } });

  return {
    async createProjectGroup(input) {
      const now = new Date().toISOString();
      const group: ProjectGroup = {
        id: uid("g"),
        name: input.name,
        projectIds: [...new Set(input.projectIds)],
        createdAt: now,
        updatedAt: now,
      };
      save(group);
      return delay(group, 80);
    },

    async updateProjectGroup(id, patch) {
      const current = find(id);
      const group: ProjectGroup = {
        ...current,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.projectIds !== undefined ? { projectIds: [...new Set(patch.projectIds)] } : {}),
        updatedAt: new Date().toISOString(),
      };
      save(group);
      return delay(group, 80);
    },

    async deleteProjectGroup(id) {
      find(id);
      world.emitDomain({ type: "projectGroup.deleted", sessionId: null, payload: { groupId: id } });
      return delay(undefined, 80);
    },

    async planCrossProject(groupId, input) {
      const group = find(groupId);
      const id = uid("pl");
      const now = new Date().toISOString();
      const title = input.title ?? `Group plan: ${group.name}`;
      const parts: CrossProjectPlanPart[] = [];
      for (const projectId of group.projectIds) {
        const project = world.snapshot.projects.find((p) => p.id === projectId);
        if (!project) {
          parts.push({
            projectId,
            projectName: "Archived project",
            sessionId: null,
            start: "skipped",
            error: "The project is archived",
            updatedAt: now,
          });
          continue;
        }
        try {
          const res = await startSession({
            projectId,
            role: "agent",
            startedBy: { kind: "user" },
            title,
            purpose: `Cross-project plan: ${group.name}`.slice(0, 300),
            workKey: `group-plan:${id}`,
            input: { text: input.brief },
            conflict: { resolution: "wait" },
          });
          parts.push({
            projectId,
            projectName: project.name,
            sessionId:
              res.status === "started" || res.status === "queued" || res.status === "joined"
                ? res.sessionId
                : null,
            start:
              res.status === "started" ||
              res.status === "queued" ||
              res.status === "joined" ||
              res.status === "skipped"
                ? res.status
                : "conflict",
            error: res.status === "conflict" ? "Matched running work" : null,
            updatedAt: new Date().toISOString(),
          });
        } catch (error) {
          parts.push({
            projectId,
            projectName: project.name,
            sessionId: null,
            start: "failed",
            error: error instanceof Error ? error.message : String(error),
            updatedAt: new Date().toISOString(),
          });
        }
      }
      const plan: CrossProjectPlan = {
        id,
        groupId,
        groupName: group.name,
        brief: input.brief,
        title: input.title ?? null,
        parts,
        createdAt: now,
        updatedAt: now,
      };
      world.emitDomain({
        type: "crossProjectPlan.created",
        sessionId: null,
        payload: { plan },
      });
      return delay(plan, 300);
    },

    async getProjectGroupPlans(groupId) {
      // Like the server: an unknown or deleted group yields an empty list rather than a 404,
      // so callers can't distinguish "no plans" from "no such group" on this endpoint.
      const plans = world.snapshot.crossProjectPlans
        .filter((p) => p.groupId === groupId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      return delay(plans, 120);
    },
  };
}
