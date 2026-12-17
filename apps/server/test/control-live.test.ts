import { describe, expect, it } from "vitest";
import { type FactoryProofItem, factoryLive } from "../src/services/control/proof";

/** A merged factory item whose loop left `note` as its last word on CI on the default branch. */
const merged = (note: string | null): FactoryProofItem => ({
  mergedAt: "2026-12-14T10:00:00.000Z",
  reverted: false,
  stage: "merged",
  note,
  mergeSha: "abc1234",
  pr: { number: 12, url: "https://github.com/acme/shop/pull/12", state: "merged" },
  checks: [],
});

describe("factoryLive", () => {
  it.each([
    [null, "live"],
    ["No CI ran on the default branch", "not_checked"],
    ["Main CI did not finish within 30 minutes", "not_checked"],
    ["Could not read CI on main for abc1234: Bad credentials", "not_checked"],
    ["Merged (no merge commit reported)", "not_checked"],
    ["CI on main failed", "not_live"],
    ["CI still fails after the revert (ci)", "not_live"],
    ["CI still fails after the revert (ci, tests)", "not_live"],
    [
      "CI on main didn't report on the revert's merge commit: the user was asked to look; a green run still resumes the loop",
      "not_checked",
    ],
  ])("reads %s as %s", (note, live) => {
    const got = factoryLive(merged(note));
    expect(got.live).toBe(live);
    if (note !== null) expect(got.liveDetail).toBe(note);
  });
});
