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
  upstreamBranch: () => OWN,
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
    ]) {
      expect(action(command), command).toBe("git_destructive");
    }
  });

  /**
   * #115: a bare push follows the branch's configured upstream, not its name. `git branch -u
   * origin/main` is safe in the classifier, and with `push.default=upstream` the bare
   * `git push` then lands the session's work on main.
   */
  it("asks for a bare push when the upstream is not the session's branch (#115)", () => {
    const retargeted = { ...worktree, upstreamBranch: () => "main" };
    for (const command of ["git push", "git push origin", "git push --force-with-lease"]) {
      const risk = classifyCommand(command, retargeted);
      expect(risk.risky ? risk.action : null, command).toBe("git_destructive");
    }
    // An explicit refspec still says where it goes, whatever the upstream is.
    expect(classifyCommand(`git push origin ${OWN}`, retargeted).risky).toBe(false);
    expect(classifyCommand(`git push origin HEAD:${OWN}`, retargeted).risky).toBe(false);
    // With its normal upstream (origin/<own branch>) the bare push stays safe.
    for (const command of ["git push", "git push origin", "git push --force-with-lease"]) {
      expect(action(command), command).toBeNull();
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
    ]) {
      expect(action(command), command).toBeNull();
    }
  });
});
