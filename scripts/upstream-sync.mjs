#!/usr/bin/env node
// Upstream sync: the git half of .github/workflows/upstream-sync.yml.
//
// Brings the official project's main (leonvanzyl/codeden, read-only) into ours on one sync
// branch, by merge commit only. It never rebases and never force-pushes: an existing sync
// branch is brought up to date by merging our main into it, and our main is never rewritten.
// On a conflict every merge is aborted, nothing is pushed, and the conflicting paths are
// reported as a held sync.
//
// Usage: node scripts/upstream-sync.mjs
// Env:   UPSTREAM_URL        official remote (default https://github.com/leonvanzyl/codeden.git)
//        SYNC_BRANCH         the one branch and pull request head (default sync/upstream)
//        GITHUB_OUTPUT       written with status, branch, base, upstream, pr_body, reason and
//                            the conflicting paths (conflicts, one per line)
//        GITHUB_STEP_SUMMARY written with the outcome
// Prints the outcome; exits 1 when the sync is held by a conflict.

import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The official project. Only its main is ever fetched. */
export const UPSTREAM_URL = "https://github.com/leonvanzyl/codeden.git";
/** The one branch (and pull request head) a sync uses. */
export const SYNC_BRANCH = "sync/upstream";

/** The checks the workflow runs on the merge result before it merges the pull request. */
const CHECKS = [
  "pnpm typecheck",
  "pnpm lint",
  "pnpm test",
  "pnpm build",
  "bash scripts/check-packed-cli.sh",
];

/** The first 7 characters of a commit id. */
const short = (sha) => sha.slice(0, 7);

/** Runs git in `cwd` and returns its trimmed stdout; null when it is allowed to fail. */
function git(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    if (allowFailure) return null;
    const stderr = error.stderr?.toString().trim();
    throw new Error(`git ${args.join(" ")} failed${stderr ? `\n${stderr}` : ""}`);
  }
}

/** Whether commit `a` is already in the history of `b`. */
function isAncestor(cwd, a, b) {
  // --is-ancestor exits 0 (no output) when it is, 1 when it is not.
  return git(cwd, ["merge-base", "--is-ancestor", a, b], { allowFailure: true }) !== null;
}

/** Two remote URLs naming the same repository (.git and a trailing slash don't matter). */
function sameRemote(a, b) {
  const normalize = (url) =>
    url
      .trim()
      .replace(/\.git$/i, "")
      .replace(/\/+$/, "")
      .toLowerCase();
  return normalize(a) === normalize(b);
}

/**
 * Merges `ref` with a merge commit (`--no-ff`, so even a fast-forward keeps both sides).
 * Returns null on success, or the conflicted paths after aborting the merge. Any other
 * failure is rethrown, so a broken checkout is not reported as a conflict.
 */
function mergeOrConflict(cwd, ref, message) {
  try {
    git(cwd, ["merge", "--no-ff", "--no-edit", "-m", message, ref]);
    return null;
  } catch (error) {
    if (git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { allowFailure: true }) === null) {
      throw error;
    }
    const conflicts = (git(cwd, ["diff", "--name-only", "--diff-filter=U"]) ?? "")
      .split(/\r?\n/)
      .filter(Boolean);
    git(cwd, ["merge", "--abort"]);
    return conflicts;
  }
}

/** The body of the one sync pull request: what came in, what ran, what did not. */
export function pullRequestBody({ base, upstream, commits }) {
  const shown = commits.slice(0, 40);
  const more = commits.length - shown.length;
  return [
    "Brings the official project's `main` into ours by merge: no rebase, no force-push, and every change of ours stays in the history.",
    "",
    `- Official: \`leonvanzyl/codeden\` main at \`${short(upstream)}\``,
    `- Our main: \`${short(base)}\``,
    "",
    `### Commits brought in (${commits.length})`,
    "",
    ...shown.map((commit) => `- \`${commit.sha}\` ${commit.subject}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
    "",
    "### What was checked",
    "",
    "This pull request is opened with `GITHUB_TOKEN`, so GitHub does not start `ci.yml` for it (the recursion guard). The sync workflow runs the checks itself on the merge result and merges this pull request only when they pass:",
    "",
    ...CHECKS.map((check) => `- \`${check}\``),
    "",
    "### What was not checked",
    "",
    "- the slow real-browser and real-process suites (`pnpm test:slow`)",
    "- the Playwright end-to-end suites (`pnpm e2e`, `pnpm e2e:desktop`) and the desktop installers",
    "- live agent turns against real providers",
  ].join("\n");
}

/** A held sync: the conflict paths, and that nothing was pushed and our main is unchanged. */
function held({ branch, base, upstream }, conflicts, reason) {
  const paths = conflicts.length > 0 ? conflicts : ["(git reported no conflicted paths)"];
  const summary = [
    "## Sync held",
    "",
    `${reason} Nothing was pushed and our main is unchanged.`,
    "",
    "Conflicting paths:",
    ...paths.map((path) => `- \`${path}\``),
    "",
    "Resolve the conflict keeping both sides' intent; the next run picks it up.",
  ].join("\n");
  return {
    status: "conflict",
    branch,
    base,
    upstream,
    reason,
    conflicts,
    commits: [],
    prBody: "",
    summary,
  };
}

/**
 * The `GITHUB_OUTPUT` block the workflow reads. A held sync reports why and on which paths (a
 * multiline value, so a path is never split on a comma), so the workflow can put them on its
 * held issue.
 */
export function syncOutputs(result, prBodyPath) {
  return [
    `status=${result.status}`,
    `branch=${result.branch}`,
    `base=${result.base}`,
    `upstream=${result.upstream}`,
    `pr_body=${prBodyPath}`,
    `reason=${result.reason ?? ""}`,
    "conflicts<<UPSTREAM_SYNC_CONFLICTS",
    ...(result.conflicts ?? []),
    "UPSTREAM_SYNC_CONFLICTS",
    "",
  ].join("\n");
}

/**
 * Merges official main into ours on the sync branch, in the repository at `cwd`. Never
 * pushes: the workflow checks the result first, then pushes the branch plainly (no force)
 * and merges the pull request only if those checks passed.
 * Returns the outcome, the commits brought in, the pull request body and a summary for the
 * run page.
 */
export function runSync({
  cwd = process.cwd(),
  upstreamUrl = process.env.UPSTREAM_URL ?? UPSTREAM_URL,
  branch = process.env.SYNC_BRANCH ?? SYNC_BRANCH,
  ourBranch = "main",
} = {}) {
  if (branch === ourBranch || branch === "main") {
    throw new Error(`The sync branch must not be ${ourBranch}: our main is never rewritten`);
  }
  const repo = resolve(cwd);
  if (git(repo, ["status", "--porcelain"]) !== "") {
    throw new Error("The working tree has changes; commit or stash them first");
  }

  // The upstream remote is the official project, read-only. A different one already in the
  // clone is refused: only leonvanzyl/codeden's main is synced, never another fork.
  const existing = git(repo, ["remote", "get-url", "upstream"], { allowFailure: true });
  if (existing === null) git(repo, ["remote", "add", "upstream", upstreamUrl]);
  else if (!sameRemote(existing, upstreamUrl)) {
    throw new Error(`upstream points at ${existing}, not the official ${upstreamUrl}`);
  }

  // Read only official main, into our own remote-tracking ref.
  git(repo, ["fetch", "--no-tags", "upstream", "+refs/heads/main:refs/remotes/upstream/main"]);
  const upstream = git(repo, ["rev-parse", "refs/remotes/upstream/main"]);
  git(repo, [
    "fetch",
    "--no-tags",
    "origin",
    `+refs/heads/${ourBranch}:refs/remotes/origin/${ourBranch}`,
  ]);
  const base = git(repo, ["rev-parse", `refs/remotes/origin/${ourBranch}`]);
  const common = { branch, base, upstream };

  if (isAncestor(repo, upstream, base)) {
    return {
      ...common,
      status: "up-to-date",
      conflicts: [],
      commits: [],
      prBody: "",
      summary: `Official main (${short(upstream)}) is already in ours (${short(base)}); nothing to sync.`,
    };
  }

  const remoteBranch = git(
    repo,
    ["ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`],
    { allowFailure: true },
  );
  if (remoteBranch !== null) {
    // The same branch every run. Bring it up to date by merging, never by resetting it, so a
    // run can only add commits to it and a plain push is always a fast-forward.
    git(repo, [
      "fetch",
      "--no-tags",
      "origin",
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ]);
    git(repo, ["checkout", "-B", branch, `refs/remotes/origin/${branch}`]);
    const conflicts = mergeOrConflict(
      repo,
      `refs/remotes/origin/${ourBranch}`,
      `Merge our ${ourBranch} into the upstream sync branch`,
    );
    if (conflicts !== null) {
      return held(common, conflicts, `Merging our ${ourBranch} into \`${branch}\` conflicted.`);
    }
  } else {
    git(repo, ["checkout", "-B", branch, `refs/remotes/origin/${ourBranch}`]);
  }

  // The commits the pull request brings in, before the merge adds its own merge commit.
  const commits = (
    git(repo, ["log", "--reverse", "--format=%h%x09%s", `${base}..${upstream}`]) ?? ""
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, ...subject] = line.split("\t");
      return { sha, subject: subject.join("\t") };
    });

  const conflicts = mergeOrConflict(
    repo,
    "refs/remotes/upstream/main",
    `Merge official main (${short(upstream)}) into ours`,
  );
  if (conflicts !== null) {
    return held(common, conflicts, `Official main (${short(upstream)}) conflicts with ours.`);
  }

  return {
    ...common,
    status: "merged",
    conflicts: [],
    commits,
    prBody: pullRequestBody({ base, upstream, commits }),
    summary: `Merged official main (${short(upstream)}) into \`${branch}\` with a merge commit. The workflow checks the result and merges the pull request only if the checks pass.`,
  };
}

function main() {
  const result = runSync();
  const bodyPath = join(process.env.RUNNER_TEMP ?? tmpdir(), "upstream-sync-pr.md");
  writeFileSync(bodyPath, result.prBody ? `${result.prBody}\n` : "");
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, syncOutputs(result, bodyPath));
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.summary}\n`);
  }
  process.stdout.write(`${result.summary}\n`);
  if (result.status === "conflict") process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
