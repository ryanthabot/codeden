import { z } from "zod";
import { GitHubIssueRef, GitHubPrRef, Id, Timestamp } from "./common";
import { InboxItemKind } from "./entities/inbox";

/**
 * The control page (the owner's one view across projects): `GET /api/control/summary`.
 * It is a read-only roll-up, computed when read like `FactoryStatus`, of what already exists:
 * today's factory digests, the inbox's own "waits on you" rule and the sessions' state. It
 * never replaces the per-project factory digest, and it stores nothing.
 */

/** Where a finished entry came from: the factory's work, or a session you started. */
export const ControlLiveSource = z.enum(["factory", "session"]);
export type ControlLiveSource = z.infer<typeof ControlLiveSource>;

/**
 * Whether finished work is live, which is a different question from whether it merged:
 * - `live`: merged, and CI on the default branch passed after it;
 * - `not_yet`: merged, and CI on the default branch is still running;
 * - `not_live`: merged, but CI on the default branch failed after it (or it was reverted);
 * - `not_checked`: merged, but nothing checked the default branch after it (no CI ran, it timed
 *   out, it couldn't be read, or no one watches it). Never read as live.
 */
export const ControlLiveState = z.enum(["live", "not_yet", "not_live", "not_checked"]);
export type ControlLiveState = z.infer<typeof ControlLiveState>;

/** One check on finished work: a factory merge check, or a GitHub check on its pull request. */
export const ControlProofCheckState = z.enum(["pass", "fail", "pending", "skipped"]);
export type ControlProofCheckState = z.infer<typeof ControlProofCheckState>;

export const ControlProofCheck = z.object({
  /** Stable id: a merge check's name (`ci`, `ui_evidence`) or a GitHub check's own name. */
  name: z.string(),
  /** What it is in plain words ("CI", "Screenshots", or the GitHub check's name). */
  label: z.string(),
  state: ControlProofCheckState,
  detail: z.string().nullable().default(null),
  /** Where its output opens, for a GitHub check. */
  url: z.string().nullable().default(null),
});
export type ControlProofCheck = z.infer<typeof ControlProofCheck>;

/** What an evidence link opens: the existing check, test or screenshot views. */
export const ControlEvidenceKind = z.enum(["checks", "tests", "screenshots", "pull_request"]);
export type ControlEvidenceKind = z.infer<typeof ControlEvidenceKind>;

export const ControlProofEvidence = z.object({
  kind: ControlEvidenceKind,
  label: z.string(),
  url: z.string(),
});
export type ControlProofEvidence = z.infer<typeof ControlProofEvidence>;

/**
 * The proof behind one finished item or pull request: whether it merged, whether it is live and
 * which of those is only a guess, the checks that ran and how they ended, links to the evidence
 * that exists, and an explicit list of what was not checked. An empty `notChecked` means every
 * listed check ran; a missing check is named there rather than left out.
 */
export const ControlProof = z.object({
  merged: z.boolean(),
  mergedAt: Timestamp.nullable().default(null),
  mergeSha: z.string().nullable().default(null),
  live: ControlLiveState,
  /** One plain line for `live`, e.g. "CI on the default branch is still running". */
  liveDetail: z.string(),
  checks: z.array(ControlProofCheck).default([]),
  evidence: z.array(ControlProofEvidence).default([]),
  notChecked: z.array(z.string()).default([]),
});
export type ControlProof = z.infer<typeof ControlProof>;

/**
 * One finished merge today, with its proof. Merged and live are different words: `proof.live`
 * is `live` only once CI on the default branch passed after the merge, and nothing here is a
 * deploy.
 */
export const ControlWentLive = z.object({
  source: ControlLiveSource,
  title: z.string(),
  /** The factory item, for factory entries. */
  itemId: Id.nullable().default(null),
  sessionId: Id.nullable().default(null),
  pr: GitHubPrRef.nullable().default(null),
  issue: GitHubIssueRef.nullable().default(null),
  /** The merge was reverted after it went in: kept and marked, never dropped. */
  reverted: z.boolean().default(false),
  /** When it merged. */
  at: Timestamp.nullable().default(null),
  /** The evidence: checks, links and what was not checked. */
  proof: ControlProof,
});
export type ControlWentLive = z.infer<typeof ControlWentLive>;

/** What a stuck entry is: factory work, a session, or a paused factory loop. */
export const ControlStuckSource = z.enum(["factory", "session", "loop"]);
export type ControlStuckSource = z.infer<typeof ControlStuckSource>;

/** Something that can't move on without a person, and why, in plain words. */
export const ControlStuck = z.object({
  source: ControlStuckSource,
  title: z.string(),
  reason: z.string(),
  itemId: Id.nullable().default(null),
  sessionId: Id.nullable().default(null),
  pr: GitHubPrRef.nullable().default(null),
  issue: GitHubIssueRef.nullable().default(null),
  /** The open inbox item it waits as, when it has one. */
  inboxItemId: Id.nullable().default(null),
});
export type ControlStuck = z.infer<typeof ControlStuck>;

/**
 * Something waiting for the owner's answer. Built only from open inbox items where
 * `inboxWaitsOnYou` is true, plus open start conflicts (the inbox counts those too), each once.
 */
export const ControlNeedsAnswer = z.object({
  inboxItemId: Id,
  kind: InboxItemKind,
  title: z.string(),
  /** The first line of what it asks, when the item says more. */
  reason: z.string().nullable().default(null),
  sessionId: Id.nullable().default(null),
  pr: GitHubPrRef.nullable().default(null),
  issue: GitHubIssueRef.nullable().default(null),
  createdAt: Timestamp.nullable().default(null),
});
export type ControlNeedsAnswer = z.infer<typeof ControlNeedsAnswer>;

/**
 * One project's part of the summary. The three lists are always present, empty or not, so the
 * page can say "Nothing went live", "Nothing is stuck" or "Nothing needs an answer" explicitly
 * instead of leaving a section blank. `projectId` is null for the workspace itself (items that
 * belong to no project).
 */
export const ControlProject = z.object({
  projectId: Id.nullable(),
  projectName: z.string(),
  wentLive: z.array(ControlWentLive).default([]),
  stuck: z.array(ControlStuck).default([]),
  needsAnswer: z.array(ControlNeedsAnswer).default([]),
});
export type ControlProject = z.infer<typeof ControlProject>;

/** `GET /api/control/summary`: the owner's daily summary across every project. */
export const ControlSummary = z.object({
  /** The local day the went-live list covers, `YYYY-MM-DD` (as the factory digests count days). */
  day: z.string(),
  generatedAt: Timestamp,
  /** Projects with anything to say, in the project list's order; a quiet project is left out. */
  projects: z.array(ControlProject),
});
export type ControlSummary = z.infer<typeof ControlSummary>;
