import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { CodeDenClient } from "@/lib/api/client";
import { createMockClient } from "@/lib/api/mock";
import { GroupPage } from "@/routes/group";
import { renderWithClient } from "./utils";

const GROUP = "g-hearth";

/**
 * The demo client with the group's members set as the snapshot would show them: an archived
 * project leaves the snapshot, so its id is still in the group but no longer in `projects`.
 */
function clientWithMembers(projectIds: string[]): CodeDenClient {
  const base = createMockClient();
  return {
    ...base,
    getSnapshot: async () => {
      const snapshot = await base.getSnapshot();
      return {
        ...snapshot,
        projectGroups: snapshot.projectGroups.map((g) =>
          g.id === GROUP ? { ...g, projectIds } : g,
        ),
      };
    },
  };
}

async function renderGroup(projectIds: string[]) {
  renderWithClient(<GroupPage groupId={GROUP} />, clientWithMembers(projectIds), {
    withRouter: true,
  });
  return (await screen.findByRole("button", { name: /Plan in/ })) as HTMLButtonElement;
}

describe("the group plan button", () => {
  it("counts only the members the plan will start, not the archived ones", async () => {
    // p-storefront and p-billing are active; p-gone is archived.
    const button = await renderGroup(["p-storefront", "p-billing", "p-gone"]);
    expect(button.textContent?.trim()).toBe("Plan in 2 projects");
  });

  it("is disabled when every member is archived", async () => {
    const button = await renderGroup(["p-gone"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Brief" }), {
      target: { value: "Do it everywhere" },
    });
    expect(button.disabled).toBe(true);
  });
});
