import { describe, expect, it } from "vitest";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * #92: at Auto (the default) a plain push that updates anything but the session's own branch
 * must ask. Otherwise a builder or scout in a dark factory lands its work on the default branch
 * directly, past the pull request, the second reading and CI.
 */
const OWN = "codeden/fix-x";
const worktree: RiskContext = {
  cwd: "/home/me/.codeden/wt/proj/abcd",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
  codedenHome: "/home/me/.codeden",
  ownBranch: OWN,
  currentBranch: () => OWN,
  env: {},
};

const action = (command: string) => {
  const risk = classifyCommand(command, worktree);
  return risk.risky ? risk.action : null;
};

describe("a push that updates anything but the session's own branch asks (#92)", () => {
  it("asks for a plain push to the default branch or another branch", () => {
    for (const command of [
      "git push origin HEAD:main",
      "git push origin codeden/other:main",
      "git push origin main",
      "git push origin main:main",
      "git push origin HEAD:refs/heads/main",
      "git push origin HEAD:master",
      "git push origin feature/x",
      "git push --all",
      // --repo gives the remote, so every operand is a refspec (#119)
      "git push --repo origin main",
      "git push --repo=origin HEAD:main",
      `git push --repo origin main ${OWN}`,
    ]) {
      expect(action(command), command).toBe("git_destructive");
    }
  });

  it("lets the session push its own branch", () => {
    for (const command of [
      "git push",
      "git push origin",
      "git push origin HEAD",
      `git push origin ${OWN}`,
      `git push -u origin ${OWN}`,
      `git push -u origin HEAD:refs/heads/${OWN}`,
      `git push origin HEAD:${OWN}`,
      `git push --repo origin ${OWN}`,
      `git push --repo origin HEAD`,
      `git push --repo=origin HEAD:refs/heads/${OWN}`,
    ]) {
      expect(action(command), command).toBeNull();
    }
  });
});
