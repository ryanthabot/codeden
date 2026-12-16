import type { FactoryItem } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecResult } from "../src/services/exec";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * The local audit runs in the builder's worktree, and only counts for the PR head when that
 * worktree is checked out there and clean (`factory-audit.test.ts`). A dirty worktree leaves the
 * security check pending, so something must ask the builder to commit and push - and the item
 * must not wait on it forever.
 */

const result = (stdout = "", code = 0): ExecResult => ({
  code,
  stdout,
  stderr: "",
  notFound: false,
  timedOut: false,
  path: null,
});

let env: FactoryEnv;
afterEach(() => env?.close());

const tick = () => env.factory.tick(env.project.id);
const item = (id: string) => env.factory.data.item(id) as FactoryItem;

/** The software factory with auto-merge and an audit command. */
function enable() {
  env.factory.setMode(env.project.id, {
    mode: "software_factory",
    limits: { ...env.project.factoryLimits, autoMerge: true },
    tuning: { auditCommand: "fake-audit" },
  } as Parameters<FactoryEnv["factory"]["setMode"]>[1]);
}

/** A classified feature, already analyzed, waiting for an agent. */
function backlogItem(): FactoryItem {
  return env.factory.data.createItem({
    projectId: env.project.id,
    workKey: `issue:${Math.floor(Math.random() * 1000) + 1}`,
    title: "Add a counter",
    summary: "Users want to count things",
    source: "discovery",
    stage: "backlog",
    type: "feature",
    investigation: {
      kind: "analysis",
      outcome: "implement",
      summary: "Missing",
      details: "A counter",
      testPath: null,
      at: new Date().toISOString(),
    },
    score: 0.5,
    acceptanceCriteria: ["Counter increments"],
    issue: { number: 3, url: "https://github.com/acme/app/issues/3", title: "Add a counter" },
  });
}

/** The PR head the local audit's checkout reads must match. */
let prHead = "";

/** Build an item until its PR is in verification, with its worktree dirty at the PR head. */
async function verifyingDirty(): Promise<{ id: string; builder: string }> {
  const created = backlogItem();
  await tick();
  const builder = item(created.id).builderSessionId as string;
  const pr = env.gh.openPr({
    sessionId: builder,
    title: created.title,
    files: ["src/counter.ts", "test/counter.test.ts"],
  });
  prHead = pr.headSha ?? "";
  await env.setStatus(builder, "idle");
  await tick();
  return { id: created.id, builder };
}

describe("a dirty builder worktree during the audit", () => {
  it("asks the builder to commit and push, and fails the item if it stays dirty", async () => {
    env = createFactoryEnv({
      // The worktree is at the PR head, but always has an uncommitted change.
      exec: async (command, args) => {
        if (command !== "git") return result();
        if (args[0] === "rev-parse") return result(`${prHead}\n`);
        if (args[0] === "status") return result(" M src/counter.ts\n");
        return result();
      },
    });
    enable();
    const { id, builder } = await verifyingDirty();

    const security = item(id).checks.find((c) => c.name === "security");
    expect(security?.state).toBe("pending");
    const asked = env.messages.filter((m) => m.sessionId === builder && /commit/i.test(m.text));
    expect(asked).toHaveLength(1);

    // Its turn ends without committing: the item fails, saying why, instead of waiting forever.
    await env.setStatus(builder, "idle");
    await tick();
    expect(item(id).stage).toBe("failed");
    expect(item(id).reason).toMatch(/uncommitted changes/i);
  });
});
