import { describe, expect, it } from "vitest";
import type { ApiRequestError } from "@/lib/api/http";
import { createMockClient } from "@/lib/api/mock";

describe("project-group mock/server parity (#312)", () => {
  it("returns 404 for unknown-group mutations and an empty plan list, like the server", async () => {
    const client = createMockClient();
    const groupId = "g-does-not-exist";

    await expect(client.updateProjectGroup(groupId, { name: "Renamed" })).rejects.toMatchObject({
      name: "ApiRequestError",
      status: 404,
      code: "project_group_not_found",
    } satisfies Partial<ApiRequestError>);

    await expect(client.deleteProjectGroup(groupId)).rejects.toMatchObject({
      name: "ApiRequestError",
      status: 404,
      code: "project_group_not_found",
    } satisfies Partial<ApiRequestError>);

    await expect(client.planCrossProject(groupId, { brief: "Do the thing" })).rejects.toMatchObject(
      {
        name: "ApiRequestError",
        status: 404,
        code: "project_group_not_found",
      } satisfies Partial<ApiRequestError>,
    );

    // Like the server: plans for an unknown group are an empty list (not a 404).
    await expect(client.getProjectGroupPlans(groupId)).resolves.toEqual([]);
  });
});
