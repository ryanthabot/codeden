import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runSync, syncOutputs } from "./upstream-sync.mjs";

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function configure(cwd) {
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  // The same content on every machine, whatever the global git config says.
  git(cwd, ["config", "core.autocrlf", "false"]);
}

// Checkout with LF line endings even on Windows (the setting must be set before the clone's
// checkout, or the CRLF files it writes look modified afterwards).
function clone(from, to) {
  execFileSync("git", ["-c", "core.autocrlf=false", "clone", "--quiet", from, to]);
  configure(to);
}

function commit(cwd, file, content, message) {
  writeFileSync(join(cwd, file), content);
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "--quiet", "-m", message]);
}

/**
 * A temp world: `upstream` is the official project, `origin` our fork (a copy of upstream
 * plus one of our commits) and `work` the clone the sync runs in.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "upstream-sync-"));
  dirs.push(dir);
  const upstream = join(dir, "upstream");
  const origin = join(dir, "origin");
  const work = join(dir, "work");
  execFileSync("git", ["init", "--quiet", "-b", "main", upstream]);
  configure(upstream);
  commit(upstream, "shared.txt", "base\n", "base");
  clone(upstream, origin);
  commit(origin, "ours.txt", "ours\n", "our own change");
  clone(origin, work);
  return { upstream, origin, work };
}

const sync = (world) =>
  runSync({ cwd: world.work, upstreamUrl: world.upstream, branch: "sync/upstream" });

describe("upstream sync", () => {
  it("merges official main into the sync branch with a merge commit", () => {
    const world = setup();
    commit(world.upstream, "upstream.txt", "official\n", "add the official file");

    const result = sync(world);

    expect(result.status).toBe("merged");
    expect(git(world.work, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("sync/upstream");
    // The commit and both of its parents: a merge commit, not a rebase or a fast-forward.
    expect(git(world.work, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ")).toHaveLength(
      3,
    );
    expect(() =>
      git(world.work, ["merge-base", "--is-ancestor", "upstream/main", "HEAD"]),
    ).not.toThrow();
    // Both sides' files are there.
    expect(readFileSync(join(world.work, "upstream.txt"), "utf8")).toBe("official\n");
    expect(readFileSync(join(world.work, "ours.txt"), "utf8")).toBe("ours\n");
    expect(result.prBody).toContain("add the official file");
    expect(result.prBody).toContain("bash scripts/check-packed-cli.sh");
    expect(result.prBody).toContain("### What was not checked");
  });

  it("does nothing when official main is already in ours", () => {
    const world = setup();

    const result = sync(world);

    expect(result.status).toBe("up-to-date");
    expect(git(world.work, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(git(world.work, ["branch", "--list", "sync/upstream"])).toBe("");
    expect(result.summary).toContain("nothing to sync");
  });

  it("aborts a conflicting merge, pushes nothing and reports the paths", () => {
    const world = setup();
    commit(world.upstream, "shared.txt", "official\n", "official edit");
    commit(world.origin, "shared.txt", "ours\n", "our edit");
    const main = git(world.work, ["rev-parse", "main"]);

    const result = sync(world);

    expect(result.status).toBe("conflict");
    expect(result.conflicts).toEqual(["shared.txt"]);
    expect(result.summary).toContain("Sync held");
    expect(result.summary).toContain("shared.txt");
    // The workflow reads these outputs to put the held sync on its issue.
    expect(result.reason).toContain("conflicts with ours");
    const outputs = syncOutputs(result, "pr.md");
    expect(outputs).toContain(`reason=${result.reason}`);
    expect(outputs).toContain(
      "conflicts<<UPSTREAM_SYNC_CONFLICTS\nshared.txt\nUPSTREAM_SYNC_CONFLICTS",
    );
    // The merge was aborted: no merge state, a clean tree, and our main is untouched.
    expect(git(world.work, ["status", "--porcelain"])).toBe("");
    expect(() => git(world.work, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).toThrow();
    expect(git(world.work, ["rev-parse", "main"])).toBe(main);
    expect(git(world.work, ["rev-parse", "HEAD"])).toBe(
      git(world.work, ["rev-parse", "origin/main"]),
    );
  });

  it("updates the same sync branch by merging again, never by resetting it", () => {
    const world = setup();
    commit(world.upstream, "a.txt", "a\n", "official A");
    expect(sync(world).status).toBe("merged");
    const firstHead = git(world.work, ["rev-parse", "HEAD"]);
    git(world.work, ["push", "--quiet", "origin", "sync/upstream"]);
    commit(world.upstream, "b.txt", "b\n", "official B");
    commit(world.origin, "c.txt", "c\n", "our C");

    const result = sync(world);

    expect(result.status).toBe("merged");
    // The first sync's merge commit is still in the history: the branch was not reset.
    expect(() => git(world.work, ["merge-base", "--is-ancestor", firstHead, "HEAD"])).not.toThrow();
    expect(readFileSync(join(world.work, "b.txt"), "utf8")).toBe("b\n");
    expect(readFileSync(join(world.work, "c.txt"), "utf8")).toBe("c\n");
  });

  it("packs the checked merge result as a bundle the merge job can fetch from the base", () => {
    const world = setup();
    commit(world.upstream, "upstream.txt", "official\n", "add the official file");
    const result = sync(world);
    expect(result.status).toBe("merged");
    const checked = git(world.work, ["rev-parse", "HEAD"]);
    const bundle = join(world.work, "sync.bundle");
    // What the check job uploads: the checked commit, with our main as the prerequisite.
    git(world.work, ["bundle", "create", bundle, "refs/heads/sync/upstream", `^${result.base}`]);

    // What the merge job does: a fresh clone of our main, then fetch the checked commit.
    const merge = join(dirname(world.work), "merge");
    clone(world.origin, merge);
    git(merge, ["fetch", bundle, "refs/heads/sync/upstream:refs/heads/sync/upstream"]);

    expect(git(merge, ["rev-parse", "refs/heads/sync/upstream"])).toBe(checked);
  });
});
