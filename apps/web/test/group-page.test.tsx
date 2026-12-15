import type { CrossProjectPlan } from "@codeden/contracts";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockClient } from "@/lib/api/mock";
import { GroupPage } from "@/routes/group";
import { renderWithClient } from "./utils";

const plan: CrossProjectPlan = {
  id: "cp-auth",
  groupId: "g-gone",
  groupName: "Gone group",
  brief: "Move to the new auth library and update its tests.",
  title: "Auth migration",
  parts: [
    {
      projectId: "p-storefront",
      projectName: "Storefront",
      sessionId: "s-checkout",
      start: "started",
      error: null,
      updatedAt: "2026-12-10T09:00:00.000Z",
    },
    {
      projectId: "p-billing",
      projectName: "Billing",
      sessionId: null,
      start: "skipped",
      error: "The project is busy with a conflicting change",
      updatedAt: "2026-12-10T09:00:00.000Z",
    },
  ],
  createdAt: "2026-12-10T09:00:00.000Z",
  updatedAt: "2026-12-10T09:00:00.000Z",
};

async function renderGroup(groupId: string, plans: CrossProjectPlan[]) {
  const client = createMockClient();
  const snapshot = await client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockResolvedValue({ ...snapshot, crossProjectPlans: plans });
  return renderWithClient(<GroupPage groupId={groupId} />, client, { withRouter: true });
}

describe("GroupPage for a group that is gone", () => {
  it("still lists its plans, read-only, under the message", async () => {
    await renderGroup("g-gone", [plan]);
    expect(
      await screen.findByText("This group doesn't exist (it may have been deleted)."),
    ).toBeTruthy();
    expect(screen.getByText("Auth migration")).toBeTruthy();
    // Each part shows the state it would show on a live group page.
    expect(screen.getByText("Storefront")).toBeTruthy();
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText("Billing")).toBeTruthy();
    expect(screen.getByText("Skipped")).toBeTruthy();
    // Nothing can be planned, edited or deleted from a group that is gone.
    expect(screen.queryByRole("button", { name: /Edit group/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Plan in/ })).toBeNull();
    expect(screen.queryByLabelText("Brief")).toBeNull();
  });

  it("shows an empty plans area for an id that never existed", async () => {
    await renderGroup("g-never", []);
    expect(
      await screen.findByText("This group doesn't exist (it may have been deleted)."),
    ).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Plans" })).toBeTruthy();
    expect(screen.getByText("No cross-project plans were started from this group.")).toBeTruthy();
  });

  it("keeps an existing group's page to its own plans and controls", async () => {
    await renderGroup("g-hearth", [plan]);
    expect(await screen.findByText("Hearth Co")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Edit group/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Delete/ })).toBeTruthy();
    // The snapshot's plans can still be expanded with the older ones (main's on-demand load).
    expect(screen.getByRole("button", { name: /Show older plans/ })).toBeTruthy();
    // The plan belongs to another group, so it isn't listed here.
    expect(screen.queryByText("Auth migration")).toBeNull();
  });
});
