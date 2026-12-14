import { z } from "zod";
import { GitHubIssueRef, GitHubPrRef, Id, Timestamp } from "./common";
import { InboxItemKind } from "./entities/inbox";

/**
 * The control page (the owner's one view across projects): `GET /api/control/summary`.
 * It is a read-only roll-up, computed when read like `FactoryStatus`, of what already exists:
 * today's factory digests, the inbox's own "waits on you" rule and the sessions' state. It
 * never replaces the per-project factory digest, and it stores nothing.
 */

/** Where a "went live" entry came from: the factory's work, or a session you started. */
export const ControlLiveSource = z.enum(["factory", "session"]);
export type ControlLiveSource = z.infer<typeof ControlLiveSource>;

/** One merge that went live today. Merged and live are different words: nothing here is a deploy. */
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
