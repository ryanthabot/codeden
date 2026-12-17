import { describe, expect, it } from "vitest";
import { createMockClient } from "@/lib/api/mock";

describe("repro 308", () => {
  it("returns an empty list for an unknown group", async () => {
    const client = createMockClient();
    const plans = await client.getProjectGroupPlans("g-does-not-exist");
    expect(plans).toEqual([]);
  });
});
