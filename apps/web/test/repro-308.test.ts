import { describe, expect, it } from "vitest";
import { createMockClient } from "@/lib/api/mock";

describe("project group plans in the mock", () => {
  it("answers 404 for an unknown group, like the server", async () => {
    const client = createMockClient();
    await expect(client.getProjectGroupPlans("g-does-not-exist")).rejects.toMatchObject({
      status: 404,
      code: "project_group_not_found",
    });
  });
});
