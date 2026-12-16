import { describe, expect, it } from "vitest";
import {
  type ControlModelScore,
  ControlModelScores,
  ControlModelScoresQuery,
  SCORECARD_WINDOWS,
} from "../src";
import { ts } from "./fixtures";

const row: ControlModelScore = {
  provider: "claude",
  model: "claude-sonnet",
  finished: 5,
  accepted: 4,
  sentBack: 2,
  failed: 1,
  firstPass: 3,
  reverted: 1,
};

describe("control model scores (#20)", () => {
  it("reads the window from the query string, 30 days by default", () => {
    expect(ControlModelScoresQuery.parse({})).toEqual({ days: 30 });
    for (const days of SCORECARD_WINDOWS) {
      expect(ControlModelScoresQuery.parse({ days: String(days) })).toEqual({ days });
    }
    for (const days of ["0", "14", "365", "abc", "30.5", ""]) {
      expect(ControlModelScoresQuery.safeParse({ days }).success).toBe(false);
    }
  });

  it("round-trips the scores", () => {
    const scores: ControlModelScores = {
      days: 30,
      since: ts,
      projects: 2,
      finished: 6,
      builders: [row],
      reviewers: [{ ...row, provider: "codex", model: null, accepted: 5, failed: 0 }],
    };
    expect(ControlModelScores.parse(JSON.parse(JSON.stringify(scores)))).toEqual(scores);
  });

  it("rejects figures that can't be", () => {
    const scores = { days: 7, since: ts, projects: 1, finished: 1, builders: [], reviewers: [] };
    expect(ControlModelScores.safeParse(scores).success).toBe(true);
    expect(ControlModelScores.safeParse({ ...scores, days: 14 }).success).toBe(false);
    expect(
      ControlModelScores.safeParse({ ...scores, builders: [{ ...row, finished: -1 }] }).success,
    ).toBe(false);
    expect(
      ControlModelScores.safeParse({ ...scores, builders: [{ ...row, model: "" }] }).success,
    ).toBe(false);
  });
});
