import { describe, expect, it } from "vitest";
import {
  NO_PROJECT_REASON,
  NO_PROJECTS_REASON,
  SEVERAL_PROJECTS_REASON,
  type SplitProject,
  splitInstruction,
} from "../src/services/orchestration/send-once-split";

const shop: SplitProject = { id: "p1", name: "Shop" };
const gallery: SplitProject = { id: "p2", name: "Gallery" };
const projects = [shop, gallery];

describe("splitInstruction (send once, control page)", () => {
  it("splits a pasted multi-project instruction into one part per project", () => {
    const parts = splitInstruction(
      "Fix the checkout bug in Shop.\n\nRestyle the front page for Gallery.",
      projects,
    );
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({ projectId: "p1", projectName: "Shop", assigned: true });
    expect(parts[1]).toMatchObject({ projectId: "p2", projectName: "Gallery", assigned: true });
  });

  it("splits one line per project, with no blank lines or bullets between them", () => {
    const parts = splitInstruction(
      "In Shop fix the login bug.\nIn Gallery update the README.",
      projects,
    );
    expect(parts.map((p) => p.projectId)).toEqual(["p1", "p2"]);
    expect(parts.every((p) => p.assigned)).toBe(true);
  });

  it("splits parts separated by semicolons on one line", () => {
    const parts = splitInstruction("Fix the bug for Shop; restyle the site for Gallery", projects);
    expect(parts.map((p) => p.projectId)).toEqual(["p1", "p2"]);
  });

  it("recognises an explicit `Project name:` prefix and drops it from the title", () => {
    const parts = splitInstruction("Shop: fix the bug", projects);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      projectId: "p1",
      assigned: true,
      text: "Shop: fix the bug",
      title: "fix the bug",
    });
  });

  it("keeps bullet continuation lines with their bullet and folds one project into one part", () => {
    const parts = splitInstruction(
      "- fix the bug in Shop\n  and add a regression test\n- restyle the header for Gallery",
      projects,
    );
    expect(parts).toHaveLength(2);
    expect(parts[0]?.projectId).toBe("p1");
    expect(parts[0]?.text).toContain("fix the bug in Shop");
    expect(parts[0]?.text).toContain("and add a regression test");
    expect(parts[1]?.projectId).toBe("p2");
  });

  it("folds two bullets for the same project into one part", () => {
    const parts = splitInstruction("- fix the bug in Shop\n- tidy the tests in Shop", projects);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.projectId).toBe("p1");
    expect(parts[0]?.text).toContain("tidy the tests");
  });

  it("fans 'in all my projects' out to every project", () => {
    const parts = splitInstruction("Update the dependencies in all my projects", projects);
    expect(parts.map((p) => p.projectId)).toEqual(["p1", "p2"]);
    expect(parts.every((p) => p.assigned)).toBe(true);
  });

  it("flags a part that names no project instead of guessing", () => {
    const parts = splitInstruction("Fix the bug in Shop.\n\nDo something vague.", projects);
    expect(parts[1]).toMatchObject({
      projectId: null,
      assigned: false,
      reason: NO_PROJECT_REASON,
    });
  });

  it("flags a part that names several projects instead of picking one", () => {
    const parts = splitInstruction("Fix the bug in Shop and Gallery.", projects);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ projectId: null, assigned: false });
    expect(parts[0]?.reason).toContain(SEVERAL_PROJECTS_REASON);
  });

  it("flags everything when there are no projects", () => {
    const parts = splitInstruction("Fix the bug in Shop.", []);
    expect(parts[0]).toMatchObject({ projectId: null, reason: NO_PROJECTS_REASON });
  });

  it("treats an unbroken paragraph as one part", () => {
    const parts = splitInstruction("Please fix the bug in Shop", projects);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.projectId).toBe("p1");
  });

  it("matches single-word project names as whole words, not substrings", () => {
    const named = splitInstruction("Update the shop filters", projects);
    expect(named[0]?.projectId).toBe("p1");
    const substringOnly = splitInstruction("Update the Photoshop filters", projects);
    expect(substringOnly[0]).toMatchObject({ projectId: null, assigned: false });
  });

  it("treats an empty-ish paste as no parts", () => {
    expect(splitInstruction("   \n\n ", projects)).toHaveLength(0);
  });
});
