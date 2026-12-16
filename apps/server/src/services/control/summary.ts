import {
  type ControlNeedsAnswer,
  type ControlProject,
  type ControlStuck,
  type ControlSummary,
  type ControlWentLive,
  type FactoryItemStage,
  type FactoryLoop,
  type GitHubIssueRef,
  type GitHubPrRef,
  type GithubPr,
  type InboxItem,
  inboxWaitsOnYou,
  isFactorySession,
  type MergeCheck,
  type Project,
  type Session,
} from "@codeden/contracts";
import { localDay } from "../factory/policy";
import { factoryProof, sessionPrProof } from "./proof";

/**
 * The control page's daily summary across projects: what went live today, what is stuck (and
 * why, in plain words) and what waits for the owner's answer. It aggregates what already
 * exists and stores nothing: today's factory items, the inbox's own `inboxWaitsOnYou` rule,
 * the sessions and the GitHub PR projection. The per-project factory digest is unchanged.
 */

/** A factory item as the summary reads it (merged today, or not). */
export interface ControlFactoryItem {
  id: string;
  title: string;
  mergedAt: string | null;
  /** Its last merge was reverted (`lastMergeReverted`): kept and marked, never dropped. */
  reverted: boolean;
  pr: GitHubPrRef | null;
  issue: GitHubIssueRef | null;
  sessionId: string | null;
  /** Its stage, note, merge commit and merge checks: what its proof reads. */
  stage: FactoryItemStage;
  note: string | null;
  mergeSha: string | null;
  checks: MergeCheck[];
}

/** A factory item that waits on a person (`needsYouItems`), with what it needs. */
export interface ControlFactoryNeed {
  itemId: string;
  title: string;
  /** "Review and merge PR #12", "Retry: stopped after 3 revise rounds", ... */
  need: string;
  reason: string | null;
  pr: GitHubPrRef | null;
  issue: GitHubIssueRef | null;
  sessionId: string | null;
  /** The inbox items about it (`prInboxIds` and the spec's), so it is never listed twice. */
  inboxIds: string[];
}

/** One project's factory facts. */
export interface ControlFactoryFacts {
  items: ControlFactoryItem[];
  needsYou: ControlFactoryNeed[];
  loop: Pick<FactoryLoop, "state" | "pausedReason">;
  /** Whether the paused loop's inbox item (`inbox:factory-paused:<id>`) is open. */
  pausedItemOpen: boolean;
}

/** An open conflict, as the summary reads it (its id is its inbox item's id). */
export interface ControlConflict {
  id: string;
  projectId: string | null;
  status: string;
  purpose: string;
  createdAt: string;
}

/** A session as the summary reads it. */
export type ControlSession = Pick<
  Session,
  | "id"
  | "projectId"
  | "role"
  | "title"
  | "purpose"
  | "status"
  | "startedBy"
  | "pr"
  | "issue"
  | "result"
  | "progress"
  | "archivedAt"
>;

/** A PR from the GitHub projection, merged ones included, with its head checks. */
export type ControlPr = Pick<
  GithubPr,
  "projectId" | "number" | "title" | "url" | "state" | "sessionId" | "mergedAt" | "checks"
>;

/** Everything the pure aggregation reads. Tests script it; the server gathers it. */
export interface ControlInputs {
  /** The local day, `YYYY-MM-DD`. */
  day: string;
  now: Date;
  /** Non-archived projects, in the project list's order. */
  projects: Pick<Project, "id" | "name">[];
  factory: (projectId: string) => ControlFactoryFacts;
  /** Open inbox items. */
  inbox: InboxItem[];
  /** Open conflicts (the inbox counts them under "Needs an answer" too). */
  conflicts: ControlConflict[];
  sessions: ControlSession[];
  prs: ControlPr[];
}

const dayOf = (iso: string): string => localDay(new Date(iso));

/** The first line of a longer text, trimmed and cut short: a reason, not a transcript. */
export function firstLine(text: string | null | undefined, max = 240): string | null {
  const line = text
    ?.split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

interface Bucket {
  projectId: string | null;
  projectName: string;
  wentLive: ControlWentLive[];
  stuck: ControlStuck[];
  needsAnswer: ControlNeedsAnswer[];
}

const hasAnything = (b: Bucket): boolean =>
  b.wentLive.length + b.stuck.length + b.needsAnswer.length > 0;

/**
 * The summary from scripted or gathered inputs. Sections are built from the same rules their
 * sources use, so nothing is invented or listed twice:
 * - went live: factory items merged on `day` (reverted kept and marked) and non-factory
 *   sessions' PRs merged that day, each with its source;
 * - needs an answer: exactly the open inbox items where `inboxWaitsOnYou` is true, plus open
 *   conflicts (which the inbox counts too), each once;
 * - stuck: factory needs-you items not mirrored by a needs-answer item, ready-to-merge and
 *   failed-run notices, a paused loop with no open item, and failed sessions with no open
 *   failed-run item. Rejected/declined work is never stuck.
 */
export function buildControlSummary(input: ControlInputs): ControlSummary {
  const buckets = new Map<string | null, Bucket>();
  const bucketFor = (projectId: string | null): Bucket | null => {
    const key = projectId ?? null;
    const existing = buckets.get(key);
    if (existing) return existing;
    const project = projectId ? input.projects.find((p) => p.id === projectId) : undefined;
    // An archived (or unknown) project is left out; items of no project go to the workspace.
    if (projectId && !project) return null;
    const made: Bucket = {
      projectId,
      projectName: project?.name ?? "Workspace",
      wentLive: [],
      stuck: [],
      needsAnswer: [],
    };
    buckets.set(key, made);
    return made;
  };

  // Went live, from the factory: today's merges, reverted ones kept and marked.
  for (const project of input.projects) {
    const facts = input.factory(project.id);
    for (const item of facts.items) {
      if (!item.mergedAt || dayOf(item.mergedAt) !== input.day) continue;
      bucketFor(project.id)?.wentLive.push({
        source: "factory",
        title: item.title,
        itemId: item.id,
        sessionId: item.sessionId,
        pr: item.pr,
        issue: item.issue,
        reverted: item.reverted,
        at: item.mergedAt,
        proof: factoryProof(item),
      });
    }
  }

  // Went live, from sessions you started: their PRs that merged today. A PR the factory
  // already listed above is not listed again. Pull request numbers are per repository, so
  // the key is the project and the number, not the number alone: another project's #12 is
  // a different PR.
  const sessions = new Map(input.sessions.map((s) => [s.id, s]));
  const factoryPrs = new Set(
    [...buckets.values()].flatMap((b) =>
      b.wentLive.flatMap((w) => (w.pr ? [`${b.projectId}:${w.pr.number}`] : [])),
    ),
  );
  for (const pr of input.prs) {
    if (!pr.mergedAt || dayOf(pr.mergedAt) !== input.day) continue;
    if (!pr.sessionId || factoryPrs.has(`${pr.projectId}:${pr.number}`)) continue;
    const session = sessions.get(pr.sessionId);
    if (session && isFactorySession(session)) continue;
    bucketFor(pr.projectId)?.wentLive.push({
      source: "session",
      title: pr.title,
      itemId: null,
      sessionId: pr.sessionId,
      pr: { number: pr.number, url: pr.url, state: pr.state },
      issue: session?.issue ?? null,
      reverted: false,
      at: pr.mergedAt,
      proof: sessionPrProof(pr),
    });
  }
  for (const bucket of buckets.values())
    bucket.wentLive.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));

  // Needs an answer: the inbox's own rule, plus open conflicts, each once.
  const answered = new Set<string>();
  const addAnswer = (projectId: string | null, entry: ControlNeedsAnswer): void => {
    if (answered.has(entry.inboxItemId)) return;
    answered.add(entry.inboxItemId);
    bucketFor(projectId)?.needsAnswer.push(entry);
  };
  for (const item of input.inbox) {
    if (item.status !== "open" || !inboxWaitsOnYou(item)) continue;
    addAnswer(item.projectId, {
      inboxItemId: item.id,
      kind: item.kind,
      title: item.title,
      reason: firstLine(item.body),
      sessionId: item.sessionId,
      pr: item.pr,
      issue: item.issue,
      createdAt: item.createdAt,
    });
  }
  for (const conflict of input.conflicts) {
    if (conflict.status !== "open") continue;
    addAnswer(conflict.projectId, {
      inboxItemId: conflict.id,
      kind: "conflict",
      title: `Already running: ${conflict.purpose}`,
      reason: "Another session is working on the same thing",
      sessionId: null,
      pr: null,
      issue: null,
      createdAt: conflict.createdAt,
    });
  }

  // Stuck: never an entry already listed under needs an answer.
  const seen = new Set<string>();
  /** Inbox items already listed with their factory item, so they are not listed again. */
  const coveredInbox = new Set<string>();
  const addStuck = (projectId: string | null, entry: ControlStuck, key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    bucketFor(projectId)?.stuck.push(entry);
  };
  const openItems = new Map(input.inbox.filter((i) => i.status === "open").map((i) => [i.id, i]));
  for (const project of input.projects) {
    const facts = input.factory(project.id);
    // Factory work waiting on a person, unless its own inbox item already needs an answer.
    for (const need of facts.needsYou) {
      if (need.inboxIds.some((id) => answered.has(id))) continue;
      const open = need.inboxIds.find((id) => openItems.has(id)) ?? null;
      addStuck(
        project.id,
        {
          source: "factory",
          title: need.title,
          reason: need.reason ? `${need.need}: ${need.reason}` : need.need,
          itemId: need.itemId,
          sessionId: need.sessionId,
          pr: need.pr,
          issue: need.issue,
          inboxItemId: open,
        },
        `factory:${need.itemId}`,
      );
      // Its inbox notices are about the same work: listed once, with the factory's reason.
      if (open) coveredInbox.add(open);
    }
    // A paused loop with no open item (a budget pause raises none); with an item it is
    // already listed above, under needs an answer or as a notice.
    if (facts.loop.state === "paused" && facts.loop.pausedReason && !facts.pausedItemOpen) {
      addStuck(
        project.id,
        {
          source: "loop",
          title: `${project.name}: factory paused`,
          reason: facts.loop.pausedReason,
          itemId: null,
          sessionId: null,
          pr: null,
          issue: null,
          inboxItemId: null,
        },
        `loop:${project.id}`,
      );
    }
  }
  for (const item of openItems.values()) {
    if (coveredInbox.has(item.id)) continue;
    if (inboxWaitsOnYou(item)) continue;
    if (item.kind === "run_failed") {
      // The factory's own sessions' failures are the factory's to handle, not stuck.
      if (item.notify === "factory") continue;
      addStuck(
        item.projectId,
        {
          source: "session",
          title: item.title,
          reason: firstLine(item.body) ?? "The run failed",
          itemId: null,
          sessionId: item.sessionId,
          pr: item.pr,
          issue: item.issue,
          inboxItemId: item.id,
        },
        `inbox:${item.id}`,
      );
    } else if (item.kind === "pr_review") {
      const session = item.sessionId ? sessions.get(item.sessionId) : undefined;
      addStuck(
        item.projectId,
        {
          source: session && isFactorySession(session) ? "factory" : "session",
          title: item.title,
          reason:
            firstLine(item.body) ??
            (item.pr
              ? `PR #${item.pr.number} is ready for you to review and merge`
              : "Ready for review"),
          itemId: null,
          sessionId: item.sessionId,
          pr: item.pr,
          issue: item.issue,
          inboxItemId: item.id,
        },
        `inbox:${item.id}`,
      );
    }
  }
  // Failed sessions with no open failed-run item (it may have been dismissed): still stuck.
  // A session already listed under needs an answer (a question, an approval) is not repeated.
  const answeredSessions = new Set(
    [...buckets.values()].flatMap((b) =>
      b.needsAnswer.flatMap((a) => (a.sessionId ? [a.sessionId] : [])),
    ),
  );
  for (const session of input.sessions) {
    if (session.role !== "agent" || !session.projectId || session.archivedAt) continue;
    if (isFactorySession(session)) continue;
    if (answeredSessions.has(session.id)) continue;
    if (session.status !== "failed" && session.status !== "interrupted") continue;
    const open = [...openItems.values()].some(
      (i) => i.kind === "run_failed" && i.sessionId === session.id,
    );
    if (open) continue;
    addStuck(
      session.projectId,
      {
        source: "session",
        title: session.title ?? session.purpose,
        reason:
          firstLine(session.result?.summary) ??
          firstLine(session.progress?.text) ??
          (session.status === "interrupted" ? "The run was interrupted" : "The run failed"),
        itemId: null,
        sessionId: session.id,
        pr: session.pr,
        issue: session.issue,
        inboxItemId: null,
      },
      `session:${session.id}`,
    );
  }

  const projects: ControlProject[] = [];
  for (const project of input.projects) {
    const bucket = buckets.get(project.id);
    if (bucket && hasAnything(bucket)) projects.push(bucket);
  }
  // The workspace's own items (no project) come last, under their own name.
  const workspace = buckets.get(null);
  if (workspace && hasAnything(workspace)) projects.push(workspace);
  return { day: input.day, generatedAt: input.now.toISOString(), projects };
}
