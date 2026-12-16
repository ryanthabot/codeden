import { describe, expect, it } from "vitest";
import { readOnlyCommandDenial } from "../src/policy/read-only";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
};

const action = (command: string) => {
  const risk = classifyCommand(command, posix);
  return risk.risky ? risk.action : null;
};

describe("gh commands that change state ask at auto (#93)", () => {
  it("asks before merging, closing or otherwise writing through gh", () => {
    for (const cmd of [
      "gh pr merge 12",
      "gh pr merge 12 --admin --squash",
      "gh pr close 12",
      "gh pr create --title x --body y",
      "gh release create v1",
      "gh secret set FOO",
      "gh workflow run ci",
    ]) {
      expect(action(cmd), cmd).toBe("outside_worktree");
    }
  });

  it("asks before gh api changes anything", () => {
    for (const cmd of [
      "gh api -X POST repos/o/r/issues",
      "gh api repos/o/r/issues -f title=x",
      "gh api graphql -F query=@q.graphql",
      "gh api --method=DELETE repos/o/r/issues/1",
      "gh api repos/o/r/issues --input body.json",
    ]) {
      expect(action(cmd), cmd).toBe("outside_worktree");
    }
  });

  it("keeps reads free", () => {
    for (const cmd of [
      "gh pr view 12",
      "gh pr diff 12",
      "gh pr checks 12",
      "gh issue list",
      "gh run view 5",
      "gh search issues login --repo o/r",
      "gh status",
      "gh api repos/o/r/pulls",
      "gh api -X GET repos/o/r/issues --paginate",
    ]) {
      expect(action(cmd), cmd).toBeNull();
    }
  });

  it("still refuses the writes in a read-only session", () => {
    for (const cmd of ["gh pr merge 12", "gh pr close 12", "gh release create v1"]) {
      expect(readOnlyCommandDenial(cmd), cmd).toMatch(/read-only/);
    }
    expect(readOnlyCommandDenial("gh pr view 12")).toBeUndefined();
  });
});
