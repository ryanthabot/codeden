import { type FactoryItem, FactoryItem as FactoryItemSchema } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { aggregateModelScores } from "../src/services/control/model-scores";

/**
 * The control page's model scores: the existing scorecard counting, aggregated over every
 * project's finished items by provider and model, builder and reviewer apart (issue #20).
 */

const NOW = new Date("2026-12-14T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

/** A factory item with only what a test says; the rest are the schema's defaults. */
function item(over: Partial<FactoryItem> & { id: string; projectId: string }): FactoryItem {
  return FactoryItemSchema.parse({
    workKey: `factory:${over.id}`,
    title: over.id,
    summary: "",
    source: "issue",
    area: null,
    acceptanceCriteria: [],
    score: null,
    stage: "merged",
    issue: null,
    pr: null,
    builderSessionId: null,
    builderProvider: null,
    reviewerSessionId: null,
    reviewerProvider: null,
    reviewerNote: null,
    review: null,
    checks: [],
    attempts: 0,
    reason: null,
    note: null,
    mergeSha: null,
    revertOf: null,
    triageRequestedAt: null,
    createdAt: new Date(NOW.getTime() - 10 * DAY).toISOString(),
    updatedAt: new Date(NOW.getTime() - DAY).toISOString(),
    mergedAt: null,
    finishedAt: null,
    ...over,
  });
}

/** The models of the scripted sessions, as `SessionRepo.modelsOf` returns them. */
const models = new Map<string, string | null>([
  ["b1", "claude-sonnet"],
  ["b2", "claude-sonnet"],
  ["r1", "gpt-5"],
  ["b3", "claude-opus"],
  ["r2", "gpt-5"],
  ["b4", "codex-mini"],
]);

const inWindow = new Date(NOW.getTime() - 2 * DAY).toISOString();

const items: FactoryItem[] = [
  // Project one: a first-pass merge, and a failure after two revise rounds.
  item({
    id: "i1",
    projectId: "p1",
    builderProvider: "claude",
    builderSessionId: "b1",
    reviewerProvider: "codex",
    reviewerSessionId: "r1",
    mergedAt: inWindow,
  }),
  item({
    id: "i2",
    projectId: "p1",
    stage: "failed",
    failureKind: "checks",
    attempts: 2,
    builderProvider: "claude",
    builderSessionId: "b2",
    finishedAt: inWindow,
  }),
  // Project two: a merge after one revise round.
  item({
    id: "i3",
    projectId: "p2",
    builderProvider: "claude",
    builderSessionId: "b3",
    reviewerProvider: "codex",
    reviewerSessionId: "r2",
    attempts: 1,
    mergedAt: inWindow,
  }),
  // Project two: merged before the window, so it doesn't count.
  item({
    id: "i4",
    projectId: "p2",
    builderProvider: "claude",
    builderSessionId: "b3",
    mergedAt: new Date(NOW.getTime() - 60 * DAY).toISOString(),
  }),
  // Project two: still building, so it has no finished work to score.
  item({
    id: "i5",
    projectId: "p2",
    stage: "building",
    builderProvider: "codex",
    builderSessionId: "b4",
  }),
];

describe("control model scores", () => {
  it("aggregates accepted, sent back and failed per provider and model across projects", () => {
    const scores = aggregateModelScores(items, { models }, NOW, 30);
    expect(scores.days).toBe(30);
    expect(scores.projects).toBe(2);
    expect(scores.finished).toBe(3);

    const sonnet = scores.builders.find(
      (r) => r.provider === "claude" && r.model === "claude-sonnet",
    );
    expect(sonnet).toMatchObject({
      finished: 2,
      accepted: 1,
      sentBack: 2,
      failed: 1,
      firstPass: 1,
    });

    const opus = scores.builders.find((r) => r.provider === "claude" && r.model === "claude-opus");
    expect(opus).toMatchObject({ finished: 1, accepted: 1, sentBack: 1, failed: 0 });

    // The reviewer side is kept apart, and the failed item had no reviewer to count.
    expect(scores.reviewers).toHaveLength(1);
    expect(scores.reviewers[0]).toMatchObject({
      provider: "codex",
      model: "gpt-5",
      finished: 2,
      accepted: 2,
      sentBack: 1,
      failed: 0,
    });
  });

  it("shows no data for a model with no finished work, not zero failures", () => {
    // codex-mini is still building: it has no finished work, so it gets no row.
    const scores = aggregateModelScores(items, { models }, NOW, 7);
    expect(scores.builders.map((r) => r.model)).not.toContain("codex-mini");
    expect(scores.finished).toBe(3);
  });

  it("is empty when nothing finished in the window", () => {
    const unfinished = items.filter((i) => i.id === "i5" || i.id === "i4");
    const scores = aggregateModelScores(unfinished, { models }, NOW, 7);
    expect(scores).toMatchObject({ finished: 0, projects: 0, builders: [], reviewers: [] });
  });
});
