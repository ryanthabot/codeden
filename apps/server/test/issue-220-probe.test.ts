import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * Regression test for issue #220: a spot-check note is free text a person pastes an error or
 * config into, so it can carry a token. Filed as a GitHub issue it must be redacted, as the
 * reviewer's summary next to it already is.
 */

let env: FactoryEnv;
afterEach(() => env?.close());

/** Record a problem with `note` on a pending spot-check and return the filed issue body. */
async function filedBody(note: string): Promise<string> {
  env = createFactoryEnv();
  const at = new Date().toISOString();
  const item = env.factory.data.createItem({
    projectId: env.project.id,
    workKey: "issue:220",
    title: "A widget",
    summary: "Build a widget",
    source: "issue",
    stage: "merged",
    mergedAt: at,
    spotCheck: {
      reason: "sampled",
      state: "pending",
      sampledAt: at,
      checkedAt: null,
      note: null,
      issue: null,
    },
  });
  const res = await env.factory.decideSpotCheck(env.project.id, item.id, {
    verdict: "problem",
    note,
    fileIssue: true,
  });
  expect(res.issueError).toBeNull();
  const filed = env.gh.issues.find((i) => i.number === res.item.spotCheck?.issue?.number);
  expect(filed?.body).toBeTypeOf("string");
  return filed?.body ?? "";
}

describe("a spot-check note filed as an issue (issue #220)", () => {
  it("has its secrets redacted in the issue body", async () => {
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const body = await filedBody(`The deploy failed:\nGITHUB_TOKEN=${secret}`);
    expect(body).not.toContain(secret);
    expect(body).toContain("[redacted]");
  });

  it("leaves an ordinary note as it was", async () => {
    const note = "The empty state overlaps the footer at 320px.";
    expect((await filedBody(note)).startsWith(note)).toBe(true);
  });
});
