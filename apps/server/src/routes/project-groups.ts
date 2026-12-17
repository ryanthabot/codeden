import {
  CreateProjectGroupRequest,
  type CrossProjectPlanResponse,
  type CrossProjectPlansResponse,
  type DeleteProjectGroupResponse,
  PlanCrossProjectRequest,
  type ProjectGroupResponse,
  type ProjectGroupsResponse,
  UpdateProjectGroupRequest,
} from "@codeden/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { jsonBody } from "./validate";

/**
 * `/api/project-groups`: the owner's groups of projects and the cross-project plans planned
 * from them (control page). Groups are organisation only; a plan starts one session per
 * project and its parts follow those sessions.
 */
export function projectGroupRoutes(s: AppServices) {
  const groups = s.projectGroups;
  return new Hono()
    .get("/", (c) => c.json<ProjectGroupsResponse>({ groups: groups.list() }))
    .post("/", jsonBody(CreateProjectGroupRequest), (c) => {
      const group = groups.create(c.req.valid("json"));
      return c.json<ProjectGroupResponse>({ group }, 201);
    })
    .get("/:id", (c) => c.json<ProjectGroupResponse>({ group: groups.get(c.req.param("id")) }))
    .patch("/:id", jsonBody(UpdateProjectGroupRequest), (c) =>
      c.json<ProjectGroupResponse>({
        group: groups.update(c.req.param("id"), c.req.valid("json")),
      }),
    )
    .delete("/:id", (c) => {
      groups.delete(c.req.param("id"));
      return c.json<DeleteProjectGroupResponse>({ ok: true });
    })
    .get("/:id/plans", (c) =>
      c.json<CrossProjectPlansResponse>({ plans: groups.plans(c.req.param("id")) }),
    )
    .post("/:id/plan", jsonBody(PlanCrossProjectRequest), async (c) =>
      c.json<CrossProjectPlanResponse>({
        plan: await groups.plan(c.req.param("id"), c.req.valid("json")),
      }),
    );
}
