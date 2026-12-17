import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      // --repo gives the remote, so every operand is a refspec (#119)
      "git push --repo origin main",
      "git push --repo=origin HEAD:main",
      `git push --repo origin main ${OWN}`,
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

  /**
   * #131: a line is classified before any of it runs, and each command of it with the same
   * context. A command that retargets the upstream is not risky, so the bare push after it was
   * judged by the old upstream (the session's own branch) and ran freely, landing the work on
   * main.
   */
  it.each([
    "git branch -u origin/main && git push",
    "git branch --set-upstream-to=origin/main && git push",
    `git config branch.${OWN}.merge refs/heads/main && git push`,
    "git branch -u origin/main && git push origin",
  ])("asks for a bare push after a retarget in the same line: %s (#131)", (command) => {
    const risk = classifyCommand(command, worktree);
    expect(risk.risky ? risk.action : null, command).toBe("git_destructive");
  });

  it.each([
    "git status && git push",
    `git branch -u origin/${OWN} && git push`,
    `git config branch.${OWN}.merge refs/heads/${OWN} && git push`,
    "git config branch.other.merge refs/heads/main && git push",
    "git push && git branch -u origin/main",
    `git branch -u origin/main && git push origin HEAD:${OWN}`,
  ])("keeps a bare push safe when the line doesn't retarget it away: %s (#131)", (command) => {
    expect(action(command), command).toBeNull();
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

/**
 * #129: a bare push doesn't only follow the upstream. `push.default=matching` pushes every
 * branch present on both ends (main included), `remote.<remote>.push` gives the refspecs and
 * `remote.<remote>.mirror` pushes everything, and all three can come from `-c`, the repository
 * config or the user's global config.
 */
describe("a bare push follows the refspecs git's config gives it (#129)", () => {
  it("asks when -c changes what a bare push updates", () => {
    for (const command of [
      "git -c push.default=matching push",
      "git -c push.default=matching push origin",
      "git -c remote.origin.mirror=true push",
      `git -c remote.origin.push=refs/heads/${OWN}:refs/heads/main push`,
      `git -c branch.${OWN}.merge=refs/heads/main push`,
      "git --config-env=push.default=PUSH_DEFAULT push",
    ]) {
      expect(action(command), command).toBe("git_destructive");
    }
    // Settings that keep it on the session's branch stay free.
    for (const command of [
      "git -c push.default=current push",
      "git -c push.default=nothing push",
      `git -c remote.origin.push=refs/heads/${OWN}:refs/heads/${OWN} push`,
    ]) {
      expect(action(command), command).toBeNull();
    }
  });

  it("asks when the repository's push config sends a bare push past the session's branch", () => {
    const root = mkdtempSync(join(tmpdir(), "codeden-push-"));
    const git = join(root, ".git");
    mkdirSync(git, { recursive: true });
    writeFileSync(join(git, "HEAD"), `ref: refs/heads/${OWN}\n`);
    const config = (...extra: string[]) =>
      writeFileSync(
        join(git, "config"),
        [
          `[branch "${OWN}"]`,
          "\tremote = origin",
          `\tmerge = refs/heads/${OWN}`,
          ...extra,
          "",
        ].join("\n"),
      );
    const ctx = { cwd: root, ownBranch: OWN };
    config();
    expect(classifyCommand("git push", ctx).risky).toBe(false);
    for (const [name, lines, command] of [
      ["push.default=matching", ["[push]", "\tdefault = matching"], "git push"],
      ["push.default=matching origin", ["[push]", "\tdefault = matching"], "git push origin"],
      ["remote.origin.mirror", ['[remote "origin"]', "\tmirror = true"], "git push origin"],
      [
        "remote.origin.push",
        ['[remote "origin"]', "\tpush = refs/heads/main:refs/heads/main"],
        "git push origin",
      ],
    ] as const) {
      config(...lines);
      expect(classifyCommand(command, ctx).risky, name).toBe(true);
    }
    // The ordinary modes and a refspec that only updates the session's branch stay free.
    for (const [lines, command] of [
      [["[push]", "\tdefault = upstream"], "git push"],
      [["[push]", "\tdefault = simple"], "git push"],
      [['[remote "origin"]', `\tpush = refs/heads/${OWN}:refs/heads/${OWN}`], "git push"],
    ] as const) {
      config(...lines);
      expect(classifyCommand(command, ctx).risky, lines.join(" ")).toBe(false);
    }
  });

  it("asks when the user's global config changes a bare push", () => {
    const home = mkdtempSync(join(tmpdir(), "codeden-home-"));
    writeFileSync(join(home, ".gitconfig"), "[push]\n\tdefault = matching\n");
    const ctx = { ...worktree, home, platform: process.platform };
    expect(classifyCommand("git push", ctx).risky).toBe(true);
  });
});
