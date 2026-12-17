import { FactoryLimits } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { buildDigest } from "../src/services/factory/digest";
import { localDay } from "../src/services/factory/policy";
import { sampleSession } from "./helpers";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * A dismiss or allow-large-change reason is agent text: it reaches the item view, the inbox and
 * the digest, so a secret in it never reaches them (#243). Hold and release reasons already
 * redact where they are recorded (`factory-hold.test.ts`, #219). A recorded factory decision's
 * question, decision and reasoning are agent text too, and reach the inbox and the digest
 * (#255).
 */

/** A GitHub token, one of the formats the redactor knows. */
const SECRET = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, enable, backlogItem, verifying } = factorySteps(() => env);

/** Every recorded and shown text of the project: the item's texts, the inbox and the notices. */
function published(id: string): string {
  return [
    item(id).reason ?? "",
    item(id).largeChange ?? "",
    ...item(id).checks.map((c) => c.detail ?? ""),
    ...env.inbox.list().flatMap((i) => [i.title, i.body ?? ""]),
    ...env.notices.map((n) => JSON.stringify(n)),
  ].join("\n");
}

describe("a dismiss or allow-large-change reason (#243)", () => {
  it("redacts a dismiss reason where it is stored and shown", async () => {
    env = createFactoryEnv();
    await enable();
    const stopped = backlogItem("Stopped work", 7);
    env.factory.data.updateItem(stopped.id, (i) => ({
      ...i,
      stage: "failed",
      failureKind: "checks",
      reason: "merge checks failed",
    }));

    env.factory.dismiss(
      env.project.id,
      stopped.id,
      { reason: `not worth it: GITHUB_TOKEN=${SECRET}` },
      "pm",
    );

    expect(item(stopped.id).reason).toContain("[redacted]");
    expect(published(stopped.id)).not.toContain(SECRET);

    // An ordinary reason is kept as it is.
    const other = backlogItem("Another stopped work", 8);
    env.factory.data.updateItem(other.id, (i) => ({
      ...i,
      stage: "failed",
      failureKind: "checks",
      reason: "merge checks failed",
    }));
    env.factory.dismiss(env.project.id, other.id, { reason: "the spec was dropped" }, "pm");
    expect(item(other.id).reason).toBe("Dismissed by the PM: the spec was dropped");
  });

  it("redacts an allow-large-change reason where it is stored and shown", async () => {
    env = createFactoryEnv();
    await enable();
    const { id } = await verifying();

    env.factory.allowLargeChange(env.project.id, {
      itemId: id,
      reason: `it can't be split: GITHUB_TOKEN=${SECRET}`,
    });

    expect(item(id).largeChange).toContain("[redacted]");
    expect(published(id)).not.toContain(SECRET);

    // An ordinary reason is kept as it is.
    env.factory.allowLargeChange(env.project.id, {
      itemId: id,
      reason: "the scaffold can't be split",
    });
    expect(item(id).largeChange).toBe("the scaffold can't be split");
  });
});

describe("a recorded factory decision (#255)", () => {
  it("redacts a secret in its question, decision and reasoning", () => {
    env = createFactoryEnv();
    env.repo.create(
      { ...sampleSession, id: "s-decision", projectId: env.project.id },
      { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] },
    );

    const { inboxItemId } = env.factory.recordDecision(env.repo.get("s-decision"), {
      question: `Rotate the leaked key? The log showed GITHUB_TOKEN=${SECRET}`,
      decision: `Rotated it and updated the config: ${SECRET}`,
      reasoning: `The failing run printed Authorization: Bearer ${SECRET}`,
      needsHuman: true,
      options: [],
    });

    const decision = env.inbox.find(inboxItemId);
    expect(decision?.title).toContain("[redacted]");
    expect(decision?.title).not.toContain(SECRET);
    expect(decision?.body).toContain("[redacted]");
    expect(decision?.body).not.toContain(SECRET);

    // The digest reports decisions from the inbox items, so it is redacted too.
    const digest = buildDigest({
      projectId: env.project.id,
      projectName: env.project.name,
      day: localDay(env.now()),
      items: [],
      needsYou: [],
      inbox: env.inbox.list(),
      spend: { usd: 0, tokens: 0 },
      limits: FactoryLimits.parse({}),
      pausedReason: null,
    });
    expect(digest.decisions.map((d) => d.title)).toContain(decision?.title);
    expect(JSON.stringify(digest)).not.toContain(SECRET);

    // An ordinary decision is kept as it is.
    const plain = env.factory.recordDecision(env.repo.get("s-decision"), {
      question: "Migrate or polish?",
      decision: "Migrate first",
      reasoning: "The vision names the new stack",
      needsHuman: false,
      options: [],
    });
    expect(env.inbox.find(plain.inboxItemId)?.body).toContain("Migrate first");
  });
});
