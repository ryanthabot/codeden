import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReviewVerdict } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { runTool } from "../src/services/exec";
import type { FactoryContext } from "../src/services/factory/context";
import { runAudit } from "../src/services/factory/outcomes";
import { stuckDecisionId } from "../src/services/factory/stuck";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { APPROVE, factorySteps } from "./support/factory-steps";
import { removeTree } from "./support/remove-tree";

/**
 * The local audit runs in the builder's worktree. Like the remote audit (`auditCommand`,
 * `runner-audit.ts`), its result only counts for the PR head: the worktree must be checked out
 * there and clean before and after the scan, or a pass would certify code the PR doesn't contain.
 */
describe("the local audit certifies only the PR head", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await removeTree(dir);
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), "coden-audit-"));
    dirs.push(dir);
    execFileSync("git", ["init", "-q", dir]);
    git(dir, "config", "user.email", "factory@example.test");
    git(dir, "config", "user.name", "Factory");
    writeFileSync(join(dir, "src.ts"), "export const a = 1;\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "first");
    return dir;
  }

  const ctx = { exec: runTool } as unknown as FactoryContext;
  const head = (dir: string) => git(dir, "rev-parse", "HEAD");
  const audit = (dir: string, at: string, command = "git rev-parse --verify HEAD") =>
    runAudit(ctx, command, dir, at);

  it("passes when the worktree is clean at the PR head", async () => {
    const dir = repo();
    const result = await audit(dir, head(dir));
    expect(result).toMatchObject({ ok: true });
    expect(result.pending).toBeUndefined();
  });

  it("records nothing when the worktree is not the PR head", async () => {
    const dir = repo();
    const pr = head(dir);
    writeFileSync(join(dir, "src.ts"), "export const a = 2;\n");
    git(dir, "commit", "-qam", "second");
    const result = await audit(dir, pr);
    expect(result).toMatchObject({ ok: false, pending: true });
    expect(result.detail).toMatch(/not the PR head/i);
  });

  it("records nothing when the worktree is dirty", async () => {
    const dir = repo();
    writeFileSync(join(dir, "src.ts"), "export const a = 3;\n");
    const result = await audit(dir, head(dir));
    expect(result).toMatchObject({ ok: false, pending: true });
    expect(result.detail).toMatch(/uncommitted changes/i);
  });

  it("records nothing when the audit changes the worktree", async () => {
    const dir = repo();
    writeFileSync(
      join(dir, "audit.mjs"),
      "import { writeFileSync } from 'node:fs';\nwriteFileSync('src.ts', 'changed by the audit');\n",
    );
    git(dir, "add", "audit.mjs");
    git(dir, "commit", "-qm", "the audit script");
    const result = await audit(dir, head(dir), "node audit.mjs");
    expect(result).toMatchObject({ ok: false, pending: true });
    expect(result.detail).toMatch(/after the audit/i);
  });
});

/**
 * A head GitHub makes with update-branch (the merge queue, inherited CI, a CI kick) only merged
 * the default branch in: the audit that ran on the head before it still holds. `carryAuditOver`
 * does that from the `update_<sha>` mark each of those paths records.
 */
describe("the audit of a head before an update-branch", () => {
  let env: FactoryEnv;
  afterEach(() => env?.close());
  const { item, tick, enable, verifying } = factorySteps(() => env);

  it("is kept after a CI kick updates the branch", async () => {
    let head = "";
    // The builder's worktree is a clean checkout at whatever head the test says: the audit's
    // checkout reads pass, so a head without a cached result runs the audit command again.
    env = createFactoryEnv({
      exec: async (command, args) => {
        const read = command === "git" && (args[0] === "rev-parse" || args[0] === "status");
        return {
          code: 0,
          stdout: read && args[0] === "rev-parse" ? `${head}\n` : "",
          stderr: "",
          notFound: false,
          timedOut: false,
          path: null,
        };
      },
    });
    await enable("dark_factory", { tuning: { auditCommand: "fake-audit" } });
    env.gh.actions = false;
    const { id, pr } = await verifying("none");
    head = pr.headSha as string;
    await tick();
    const audits = () => env.execs.filter((e) => e.command === "fake-audit");
    expect(audits()).toHaveLength(1);
    // Main moves, CI never started: the kick brings the PR up to date on GitHub (a new head).
    env.gh.pushMain(["other.ts"]);
    env.factory.data.updateItem(id, (i) => ({
      ...i,
      nudges: { ...i.nudges, ci_kick: env.now().toISOString() },
    }));
    await tick();
    expect(env.gh.updates.map((u) => u.expectedHeadSha)).toEqual([head]);
    head = pr.headSha as string;
    await tick();
    // The audit result of the old head is the new head's too: it doesn't run again.
    expect(audits()).toHaveLength(1);
    expect(item(id).nudges[`head_${head}`]).toBeTruthy();
  });
});

/**
 * A revert opened through the GitHub API reaches verification with a pull request and no
 * builder, and a builder session that is gone leaves no worktree either: nowhere for the audit
 * to run. With an audit configured, the security check then waits on it forever, so once CI had
 * its grace the item must be marked stuck for a person instead of holding its issue.
 */
describe("the audit with no builder worktree", () => {
  let env: FactoryEnv;
  afterEach(() => env?.close());
  const { item, tick, enable } = factorySteps(() => env);

  it("marks a revert stuck after the CI grace instead of waiting forever", async () => {
    env = createFactoryEnv();
    await enable("dark_factory", { tuning: { auditCommand: "fake-audit" } });
    const pr = env.gh.openPr({
      sessionId: null,
      title: 'Revert "Add a counter"',
      files: ["src/counter.ts", "test/counter.test.ts"],
      checks: "success",
    });
    const head = pr.headSha as string;
    const at = env.now().toISOString();
    const created = env.factory.data.createItem({
      projectId: env.project.id,
      workKey: `factory:revert:${pr.ref.number}`,
      title: 'Revert "Add a counter"',
      summary: "CI on main failed after #3 was merged",
      source: "revert",
      stage: "verifying",
      type: "bug",
      pr: pr.ref,
      // An exact revert: its automated check approves the head, so the audit is the only wait.
      agentReview: true,
      review: ReviewVerdict.parse(APPROVE),
      nudges: { verifying: at, [`verdict_${head}`]: at },
    });
    await tick();
    const security = () => item(created.id).checks.find((c) => c.name === "security");
    expect(security()).toMatchObject({ state: "pending", detail: "Audit not run yet" });
    // Past the CI grace the audit still has nowhere to run: the item must not wait forever.
    env.clock.offsetMs += 61_000;
    await tick();
    expect(item(created.id)).toMatchObject({ stage: "failed", failureKind: "stuck" });
    expect(item(created.id).reason).toMatch(/audit/i);
    // The owner hears about it: a dark factory records it as a decision for the user.
    expect(env.inbox.find(stuckDecisionId(created.id))?.status).toBe("open");
  });
});
