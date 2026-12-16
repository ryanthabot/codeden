import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { classifyCommand } from "../src/policy/risk";
import { currentGitBranch, upstreamGitBranch } from "../src/util/git-head";

describe("reading git's files", () => {
  it("reads HEAD and the upstream of a checkout and of a worktree, without running git", () => {
    const root = mkdtempSync(join(tmpdir(), "codeden-head-"));
    const main = join(root, "main");
    const wt = join(root, "wt");
    const admin = join(main, ".git", "worktrees", "wt");
    mkdirSync(admin, { recursive: true });
    mkdirSync(wt);
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/codeden/fix-ab12\n");
    // A worktree's git directory points at the repository's common one, where config lives.
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
    const config = join(main, ".git", "config");
    const writeConfig = (upstream: string) =>
      writeFileSync(
        config,
        [
          "[core]",
          "\tbare = false",
          '[branch "main"]',
          "\tremote = origin",
          "\tmerge = refs/heads/main",
          '[branch "codeden/fix-ab12"]',
          "\tremote = origin",
          `\tmerge = refs/heads/${upstream}`,
        ].join("\n"),
      );
    writeConfig("codeden/fix-ab12");

    expect(currentGitBranch(main)).toBe("main");
    expect(currentGitBranch(wt)).toBe("codeden/fix-ab12");
    expect(upstreamGitBranch(main, "main")).toBe("main");
    expect(upstreamGitBranch(wt, "codeden/fix-ab12")).toBe("codeden/fix-ab12");
    expect(upstreamGitBranch(wt, "not-a-branch")).toBeUndefined();

    // The classifier reads both when the session has a branch of its own (and no global
    // config: the home is a folder under the test's root, not the machine's).
    const home = join(root, "home");
    const ctx = { cwd: wt, ownBranch: "codeden/fix-ab12", home };
    expect(classifyCommand("git push --force-with-lease", ctx)).toEqual({ risky: false });

    // `git branch -u origin/main` retargets the upstream; a bare push then follows it to main.
    writeConfig("main");
    expect(upstreamGitBranch(wt, "codeden/fix-ab12")).toBe("main");
    expect(classifyCommand("git push", ctx)).toMatchObject({
      risky: true,
      action: "git_destructive",
    });
    expect(
      classifyCommand("git push --force-with-lease", { cwd: main, ownBranch: "x", home }),
    ).toMatchObject({ risky: true, action: "git_destructive" });

    writeFileSync(join(admin, "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    expect(currentGitBranch(wt)).toBeUndefined();
    expect(currentGitBranch(join(root, "missing"))).toBeUndefined();
    expect(upstreamGitBranch(join(root, "missing"), "main")).toBeUndefined();
  });
});
