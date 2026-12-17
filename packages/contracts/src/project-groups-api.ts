import { z } from "zod";
import { Id } from "./common";
import { CrossProjectPlan, ProjectGroup } from "./entities/project-group";

/** HTTP shapes for project groups and cross-project plans (`/api/project-groups`). */

export const CreateProjectGroupRequest = z.object({
  name: z.string().trim().min(1).max(100),
  /** Members; unknown or archived project ids are refused when the group is made. */
  projectIds: z.array(Id).max(500).default([]),
});
export type CreateProjectGroupRequest = z.infer<typeof CreateProjectGroupRequest>;

/**
 * Rename a group, change its members (the full list wanted: adding and removing are both a
 * change of it), or both. Changing members touches nothing in the projects themselves.
 */
export const UpdateProjectGroupRequest = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    projectIds: z.array(Id).max(500).optional(),
  })
  .refine((r) => r.name !== undefined || r.projectIds !== undefined, {
    message: "Nothing to change",
  });
export type UpdateProjectGroupRequest = z.infer<typeof UpdateProjectGroupRequest>;

export const ProjectGroupResponse = z.object({ group: ProjectGroup });
export type ProjectGroupResponse = z.infer<typeof ProjectGroupResponse>;

export const ProjectGroupsResponse = z.object({ groups: z.array(ProjectGroup) });
export type ProjectGroupsResponse = z.infer<typeof ProjectGroupsResponse>;

/** `DELETE /api/project-groups/:id`: the group is gone; its projects and plans stay. */
export const DeleteProjectGroupResponse = z.object({ ok: z.literal(true) });
export type DeleteProjectGroupResponse = z.infer<typeof DeleteProjectGroupResponse>;

/**
 * Plan one change across a group: the brief goes to one new agent session per active project.
 * The brief is the whole instruction; each part carries only its project and session.
 */
export const PlanCrossProjectRequest = z.object({
  brief: z.string().trim().min(1).max(20_000),
  /** The plan's name; sessions default to a title made from it. */
  title: z.string().trim().min(1).max(200).optional(),
});
export type PlanCrossProjectRequest = z.infer<typeof PlanCrossProjectRequest>;

export const CrossProjectPlanResponse = z.object({ plan: CrossProjectPlan });
export type CrossProjectPlanResponse = z.infer<typeof CrossProjectPlanResponse>;

export const CrossProjectPlansResponse = z.object({ plans: z.array(CrossProjectPlan) });
export type CrossProjectPlansResponse = z.infer<typeof CrossProjectPlansResponse>;
