import { afterEach, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * The local audit runs in the builder's worktree and only counts for a worktree that is clean at
 * the PR head. When the builder left uncommitted changes (or is not at the head), the security
 * check must not wait forever: the builder is asked to commit and push, once per head.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, lastMessageTo, enable, backlogItem, openPr } = factorySteps(() => env);

const clean = (stdout = "") => ({
  code: 0,
  stdout,
  stderr: "",
  notFound: false,
  timedOut: false,
  path: null,
});

it("asks the builder to commit and push when its worktree is dirty", async () => {
  let prHead = "";
  let dirty = true;
  env = createFactoryEnv({
    exec: async (command, args) => {
      if (command !== "git") return clean();
      if (args[0] === "rev-parse") return clean(`${prHead}\n`);
      if (args[0] === "status") return clean(dirty ? " M src/counter.ts\n" : "");
      return clean();
    },
  });
  await enable("software_factory", { tuning: { auditCommand: "fake-audit" } });
  const created = backlogItem();
  await tick();
  const { pr, builder } = await openPr(created.id);
  prHead = pr.headSha ?? "";
  await tick();

  // The audit cannot certify a dirty worktree: security stays pending, saying why.
  expect(item(created.id).checks.find((c) => c.name === "security")).toMatchObject({
    state: "pending",
    detail: expect.stringMatching(/uncommitted changes/i),
  });
  // And the builder is asked to commit and push, instead of the item waiting forever.
  expect(lastMessageTo(builder)).toMatch(/commit and push/i);

  // The builder commits (or discards) and ends its turn: the audit now runs and certifies the head.
  dirty = false;
  await env.setStatus(builder, "idle");
  await tick();
  expect(item(created.id).checks.find((c) => c.name === "security")?.detail).not.toMatch(
    /uncommitted changes/i,
  );
});

it("fails the item when the builder leaves its worktree dirty after being asked", async () => {
  let prHead = "";
  env = createFactoryEnv({
    exec: async (command, args) => {
      if (command !== "git") return clean();
      if (args[0] === "rev-parse") return clean(`${prHead}\n`);
      if (args[0] === "status") return clean(" M src/counter.ts\n");
      return clean();
    },
  });
  await enable("software_factory", { tuning: { auditCommand: "fake-audit" } });
  const created = backlogItem();
  await tick();
  const { pr, builder } = await openPr(created.id);
  prHead = pr.headSha ?? "";
  await tick();
  expect(env.messages.filter((m) => m.sessionId === builder)).toHaveLength(1);

  // The builder's turn comes and goes without committing: the item fails, it doesn't wait forever.
  await env.setStatus(builder, "idle");
  await tick();
  expect(item(created.id).stage).toBe("failed");
  expect(item(created.id).reason).toMatch(/audit can't certify/i);
});
