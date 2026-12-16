import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * A dismiss or allow-large-change reason is agent text: it reaches the item view, the inbox and
 * the digest, so a secret in it never reaches them (#243). Hold and release reasons already
 * redact where they are recorded (`factory-hold.test.ts`, #219).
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
