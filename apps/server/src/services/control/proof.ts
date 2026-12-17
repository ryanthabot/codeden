import type {
  ControlLiveState,
  ControlProof,
  ControlProofCheck,
  ControlProofCheckState,
  ControlProofEvidence,
  FactoryItemStage,
  GitHubPrRef,
  GithubCheck,
  GithubChecksSummary,
  MergeCheck,
  MergeCheckName,
} from "@codeden/contracts";

/**
 * The proof behind finished work on the control page: whether it merged, whether it is live and
 * what says so, the checks that ran, links to the evidence that exists, and what was not
 * checked. Merged and live are separate: `live` is only claimed when CI on the default branch
 * passed after the merge (the factory's Watching stage), never just because the PR merged.
 */

/** A factory item, as the proof reads it (the fields `FactoryItem` already has). */
export interface FactoryProofItem {
  mergedAt: string | null;
  reverted: boolean;
  stage: FactoryItemStage;
  /** The loop's last note: after a merge it says how CI on the default branch ended. */
  note: string | null;
  mergeSha: string | null;
  pr: GitHubPrRef | null;
  checks: MergeCheck[];
}

/** A pull request from the GitHub projection, with its head checks. */
export interface PrProofItem {
  number: number;
  url: string;
  mergedAt: string | null;
  checks: GithubChecksSummary;
}

/** Merge check names in plain words (the same labels the factory item page uses). */
const MERGE_CHECK_LABEL: Record<MergeCheckName, string> = {
  ci: "CI",
  tests: "Tests",
  test_results: "Test results",
  review: "Review",
  security: "Security",
  ui_evidence: "Screenshots",
  size: "Size",
  protected_paths: "Protected areas",
  owner_comment: "Owner comments",
};

/** The live state of a merged factory item, from what the loop already recorded. */
export function factoryLive(item: FactoryProofItem): {
  live: ControlLiveState;
  liveDetail: string;
} {
  if (item.reverted) return { live: "not_live", liveDetail: "Reverted after the merge" };
  if (item.stage === "watching")
    return { live: "not_yet", liveDetail: "CI on the default branch is still running" };
  if (item.stage === "merged") {
    const note = item.note?.trim();
    if (!note) return { live: "live", liveDetail: "CI on the default branch passed after it" };
    if (/^no ci ran/i.test(note)) return { live: "not_checked", liveDetail: note };
    if (/did not finish/i.test(note)) return { live: "not_checked", liveDetail: note };
    if (/^could not read ci/i.test(note)) return { live: "not_checked", liveDetail: note };
    if (/no merge commit/i.test(note)) return { live: "not_checked", liveDetail: note };
    if (/failed|fails/i.test(note)) return { live: "not_live", liveDetail: note };
    return { live: "not_checked", liveDetail: note };
  }
  return { live: "not_checked", liveDetail: "Its merge is not being watched" };
}

function mergeCheck(check: MergeCheck): ControlProofCheck {
  return {
    name: check.name,
    label: MERGE_CHECK_LABEL[check.name],
    state: check.state,
    detail: check.detail,
    url: null,
  };
}

function githubCheck(check: GithubCheck): ControlProofCheck {
  const state: ControlProofCheckState =
    check.status !== "completed"
      ? "pending"
      : check.conclusion === "success"
        ? "pass"
        : check.conclusion === "skipped" || check.conclusion === "neutral"
          ? "skipped"
          : "fail";
  return {
    name: check.name,
    label: check.name,
    state,
    detail: check.conclusion ?? check.status,
    url: check.url,
  };
}

/** Links to the evidence that exists: the PR's own check view, and tests or screenshots when they ran. */
function evidenceFor(pr: GitHubPrRef | null, checks: ControlProofCheck[]): ControlProofEvidence[] {
  if (!pr) return [];
  const passed = (name: string) => checks.some((c) => c.name === name && c.state === "pass");
  const evidence: ControlProofEvidence[] = [
    { kind: "checks", label: `PR #${pr.number} checks`, url: pr.url },
  ];
  if (passed("test_results")) evidence.push({ kind: "tests", label: "Test results", url: pr.url });
  if (passed("ui_evidence"))
    evidence.push({ kind: "screenshots", label: "Screenshots", url: pr.url });
  return evidence;
}

/** What was skipped, still running, or simply not available. Never blank-as-passed. */
function notCheckedFor(opts: {
  merged: boolean;
  live: ControlLiveState;
  checks: ControlProofCheck[];
  pr: GitHubPrRef | null;
}): string[] {
  const out: string[] = [];
  if (!opts.merged) out.push("Merge: not merged");
  if (!opts.pr) out.push("Pull request: none");
  for (const check of opts.checks) {
    if (check.state === "skipped")
      out.push(`${check.label}: skipped${check.detail ? ` - ${check.detail}` : ""}`);
    else if (check.state === "pending") out.push(`${check.label}: still running`);
  }
  if (opts.checks.length === 0) out.push("Merge checks: none recorded");
  if (opts.live !== "live") out.push("CI on the default branch after the merge");
  const has = (name: string) => opts.checks.some((c) => c.name === name);
  if (!has("ui_evidence")) out.push("Screenshots: not checked");
  if (!has("test_results")) out.push("Test results: not checked");
  if (!opts.pr) out.push("Evidence: none attached");
  return out;
}

/** The proof of one finished factory item. */
export function factoryProof(item: FactoryProofItem): ControlProof {
  const merged = item.mergedAt !== null;
  const { live, liveDetail } = merged
    ? factoryLive(item)
    : { live: "not_checked" as const, liveDetail: "It has not merged" };
  const checks = item.checks.map(mergeCheck);
  return {
    merged,
    mergedAt: item.mergedAt,
    mergeSha: item.mergeSha,
    live,
    liveDetail,
    checks,
    evidence: evidenceFor(item.pr, checks),
    notChecked: notCheckedFor({ merged, live, checks, pr: item.pr }),
  };
}

/**
 * The proof of a session's merged pull request. The factory only watches CI on the default
 * branch after its own merges, so for anyone else's merge live is unknown: `not_checked`.
 */
export function sessionPrProof(pr: PrProofItem): ControlProof {
  const merged = pr.mergedAt !== null;
  const ref: GitHubPrRef = { number: pr.number, url: pr.url, state: merged ? "merged" : "closed" };
  const checks = pr.checks.checks.map(githubCheck);
  return {
    merged,
    mergedAt: pr.mergedAt,
    mergeSha: null,
    live: "not_checked",
    liveDetail: merged
      ? "CI on the default branch after the merge is not watched for session pull requests"
      : "It has not merged",
    checks,
    evidence: evidenceFor(ref, checks),
    notChecked: notCheckedFor({ merged, live: "not_checked", checks, pr: ref }),
  };
}
