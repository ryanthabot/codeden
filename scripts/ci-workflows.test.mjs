import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runsPackedCli, workflowCommands } from "./ci-workflows.mjs";

/**
 * `curl` piped into another command, e.g. `curl -sf URL | grep -q x`: quoted strings are skipped,
 * and `||`, `&&` and `;` end the curl command first. A reader that stops early (`grep -q` after
 * its match, `head`) closes the pipe while curl may still be writing, so curl exits 23 and the
 * step fails under `-eo pipefail` although the check passed (#539). Write the response to a file
 * and read the file.
 */
const CURL_PIPED = /\bcurl\b(?:"[^"]*"|'[^']*'|[^"'|;&\n]|&(?!&))*\|(?!\|)/;

/** The lines of a workflow (continuations joined, comments dropped) where curl is piped. */
function curlPipes(text) {
  return workflowCommands(text).filter((line) => CURL_PIPED.test(line));
}

const WORKFLOWS = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

/** A workflow file, parsed. */
function workflow(name) {
  return parse(readFileSync(join(WORKFLOWS, name), "utf8"));
}

/**
 * The permissions a job runs with: a job's own block replaces the workflow's entirely,
 * and a string form (`read-all`, `write-all`, `contents: read`) means the same.
 */
function effectivePermissions(doc, job) {
  const value = job.permissions ?? doc.permissions ?? {};
  if (typeof value !== "string") return value;
  if (value === "read-all" || value === "write-all") return { all: value.slice(0, -4) };
  const [scope, level] = value.split(":").map((part) => part.trim());
  return { [scope]: level };
}

/** Whether a job's token can write to the repository's code (or its pull requests). */
function writesCode(doc, job) {
  const permissions = effectivePermissions(doc, job);
  return (
    permissions.all === "write" ||
    ["contents", "pull-requests"].some((scope) => permissions[scope] === "write")
  );
}

/** The commands that install and check merged upstream code. */
const CHECKS = [
  "pnpm install",
  "pnpm typecheck",
  "pnpm lint",
  "pnpm test",
  "pnpm build",
  "bash scripts/check-packed-cli.sh",
];

/** Whether a job runs the merged code (directly, or through the setup action's install). */
function runsChecks(job) {
  return (job.steps ?? []).some(
    (step) =>
      (typeof step.run === "string" && CHECKS.some((check) => step.run.includes(check))) ||
      String(step.uses ?? "").startsWith("./.github/actions/setup"),
  );
}

/** The checkout steps of a job. */
function checkouts(job) {
  return (job.steps ?? []).filter((step) => String(step.uses ?? "").startsWith("actions/checkout"));
}

/** Whether a step runs `command`. */
function runs(step, command) {
  return typeof step.run === "string" && step.run.includes(command);
}

describe("CI workflows", () => {
  it.each([
    'curl -sf -H "cookie: a=$T" http://127.0.0.1:4791/ | grep -q "<title>CodeDen"',
    'curl -sf "http://x/?a=1&b=2" | head -n1',
    "X=$(curl -s http://x | jq .ok)",
    "curl -s http://x 2>&1 | tee out.txt",
    "curl -s http://x \\\n  -H 'a: b' | grep -q ok",
  ])("finds curl piped into a reader: %s", (line) => {
    expect(curlPipes(line)).toHaveLength(1);
  });

  it.each([
    "curl -sf http://127.0.0.1:4791/ > index.html",
    "curl -sf http://127.0.0.1:4791/api/health > health.json && break",
    "curl -sf http://x || true",
    'curl -sf "http://x/?a=1&b=2" > a.json; grep -q ok a.json | cat',
    "grep -q ok doctor.txt | head -n1",
    "# curl -sf http://x | grep -q ok",
  ])("leaves other commands alone: %s", (line) => {
    expect(curlPipes(line)).toEqual([]);
  });

  // The sync merges without a person, so it must run the packed CLI check CI runs, from the
  // same script: an inline copy in either workflow could drift from the other.
  it("runs the packed CLI check in CI and in the upstream sync", () => {
    for (const name of ["ci.yml", "upstream-sync.yml"]) {
      const text = readFileSync(join(WORKFLOWS, name), "utf8");
      expect(runsPackedCli(text), name).toBe(true);
    }
  });

  it("never pipe curl's output into another command", () => {
    const found = readdirSync(WORKFLOWS)
      .filter((name) => /\.ya?ml$/.test(name))
      .flatMap((name) =>
        curlPipes(readFileSync(join(WORKFLOWS, name), "utf8")).map((line) => `${name}: ${line}`),
      );
    expect(found, "write the response to a file and grep the file").toEqual([]);
  });

  // The upstream sync runs new code from the official project and its dependency install
  // scripts on a merged tree. That part must not hold a token that can write to this
  // repository; only pushing the sync branch and merging the pull request may.
  it("checks merged upstream code without a write token or a persisted checkout", () => {
    const doc = workflow("upstream-sync.yml");
    const checking = Object.entries(doc.jobs).filter(([, job]) => runsChecks(job));
    expect(
      checking.map(([name]) => name),
      "no job runs the checks",
    ).not.toHaveLength(0);

    for (const [name, job] of checking) {
      const writes = Object.entries(effectivePermissions(doc, job)).filter(
        ([, level]) => level === "write",
      );
      expect(writes, `${name} runs the checks with write permission`).toEqual([]);
      for (const step of checkouts(job)) {
        expect(
          step.with?.["persist-credentials"],
          `${name} leaves the checkout's token in the git config`,
        ).toBe(false);
      }
    }
  });

  it("merges the upstream sync pull request only after the checks on the same head", () => {
    const doc = workflow("upstream-sync.yml");
    const jobs = Object.entries(doc.jobs);
    const checked = jobs.filter(([, job]) => runsChecks(job)).map(([name]) => name);
    const merging = jobs.filter(([, job]) =>
      (job.steps ?? []).some((step) => runs(step, "gh pr merge")),
    );
    expect(merging).toHaveLength(1);
    const [name, job] = merging[0];

    // The merge job waits for the check job, so a failed check skips the merge.
    const needs = Array.isArray(job.needs) ? job.needs : [job.needs];
    for (const check of checked) {
      expect(needs, `${name} does not wait for ${check}`).toContain(check);
    }

    // Only that job can write to the code, and it does both the push and the merge.
    for (const [other, otherJob] of jobs) {
      if (writesCode(doc, otherJob)) {
        expect(other, `${other} can write the code but does not merge`).toBe(name);
      }
    }
    expect(job.steps.some((step) => runs(step, "git push"))).toBe(true);

    // The merge still compares the pull request head to the commit the checks ran on, and
    // holds the run when our main moved since the checks: BASE is the main commit they ran
    // against, so merging after it changed would merge a result nobody checked. Read the
    // commands, not the comments that explain them.
    const merge = job.steps.find((step) => runs(step, "gh pr merge"));
    expect(merge.run).toContain("headRefOid");
    expect(merge.env?.BASE, "the merge does not read the BASE the check job recorded").toContain(
      "needs.check.outputs.base",
    );
    const baseGuard = workflowCommands(merge.run).filter(
      (line) => line.includes("git rev-parse origin/main") && line.includes("$BASE"),
    );
    expect(
      baseGuard,
      "the merge does not hold the run when our main moved since the checks",
    ).not.toHaveLength(0);
  });
});
