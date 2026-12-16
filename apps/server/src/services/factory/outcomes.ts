import type { FactoryFailureKind, FactoryItem, FactoryLoop } from "@codeden/contracts";
import { errorMessage } from "../errors";
import { type FactoryContext, factoryNotice, pauseLoop, raiseInbox } from "./context";
import { escalatedInboxId } from "./merge";
import { shouldPause } from "./policy";
import { redactDetail } from "./redact";
import { isDarkFactory, raiseStuck, recordStuckDecision } from "./stuck";

const AUDIT_TIMEOUT_MS = 5 * 60_000;

/**
 * Mark an item failed and count it; pauses the loop after too many failures in a row. `kind`
 * says why (`checks` by default): an `infrastructure` failure (outside the item's code) never
 * counts towards the pause, and the loop puts it back by itself once the cause is gone
 * (`recover.ts`).
 */
export function failItem(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  reason: string,
  /** `countsAsFailure: false` keeps it out of the failure streak that pauses the loop. */
  opts: { countsAsFailure?: boolean; notify?: boolean; kind?: FactoryFailureKind } = {},
): FactoryLoop {
  const at = ctx.now().toISOString();
  const kind = opts.kind ?? "checks";
  // A reason can quote a check's detail (an audit's output, a reviewer's finding): it is
  // stored on the item, shown in the PM's status and digest, and must carry no secret.
  const safeReason = redactDetail(reason);
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "failed",
    reason: safeReason,
    failureKind: kind,
    note: null,
    finishedAt: at,
  }));
  if (opts.notify !== false) {
    factoryNotice(ctx, {
      id: `factory.failed:${item.id}`,
      projectId: item.projectId,
      target: "pm",
      event: "failed",
      title: `Factory item failed: ${item.title}`,
      text:
        kind === "infrastructure"
          ? `${safeReason}. This is outside its code: the factory puts it back by itself once the cause is gone.`
          : safeReason,
      itemIds: [item.id],
      wake: false,
    });
  }
  if (opts.countsAsFailure === false || kind !== "checks") return loop;
  const next = { ...loop, consecutiveFailures: loop.consecutiveFailures + 1 };
  const project = ctx.projects.get(item.projectId);
  if (shouldPause(next.consecutiveFailures, project.factoryLimits)) {
    return pauseLoop(
      ctx,
      next,
      `${next.consecutiveFailures} failed merge checks or reverts in a row`,
      {
        inbox: true,
        items: [item],
      },
    );
  }
  return next;
}

/**
 * A protected area was touched: hand the PR to a human and never merge it. Truly stuck
 * (`failureKind: stuck`), so one of the few things that reach the PM and the inbox (a recorded
 * decision, in a dark factory). The loop still owns the PR: it keeps it free of conflicts until
 * a person merges or closes it.
 */
export function escalate(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  checks: FactoryItem["checks"],
): FactoryLoop {
  const why = checks.find((c) => c.escalate)?.detail ?? "Needs a human";
  const current = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "escalated",
    reason: why,
    failureKind: "stuck",
    note: null,
    finishedAt: ctx.now().toISOString(),
  }));
  const keep = "Until then the factory keeps the pull request free of merge conflicts.";
  if (isDarkFactory(ctx, item.projectId)) {
    recordStuckDecision(ctx, current, {
      question: `Merge pull request #${item.pr?.number ?? "?"} (${item.title}), which touches a protected area?`,
      decision: "Left for you: the factory never merges changes to protected areas",
      why: `${why}. ${keep}`,
    });
  } else {
    raiseInbox(ctx, {
      id: escalatedInboxId(item.id),
      kind: "pr_review",
      notify: "needs_you",
      priority: "high",
      projectId: item.projectId,
      sessionId: item.builderSessionId,
      issue: item.issue,
      pr: item.pr,
      title: `Factory PR needs you: ${item.title}`,
      body: `${why}. The factory never merges changes to protected areas; review and merge it yourself or close it. ${keep}`,
    });
  }
  factoryNotice(ctx, {
    id: `factory.escalated:${item.id}`,
    projectId: item.projectId,
    target: "pm",
    event: "escalated",
    title: `Escalated to the user: ${item.title}`,
    text: why,
    itemIds: [item.id],
  });
  return loop;
}

/**
 * The item is truly stuck (it used its rebuild or required checks remain blocked): it fails as `stuck`,
 * which never counts towards the pause, and the user and the PM hear about it.
 */
export function markStuck(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  reason: string,
  action: string,
): FactoryLoop {
  const next = failItem(ctx, loop, item, reason, { kind: "stuck", notify: false });
  raiseStuck(ctx, ctx.store.item(item.id) ?? item, reason, action);
  return next;
}

/** A local audit's result: a pass or fail for `head`, or pending while it can't certify it. */
export interface AuditResult {
  ok: boolean;
  detail: string;
  pending?: boolean;
  /**
   * The builder's own worktree is why it can't certify the head (uncommitted changes, or not
   * checked out there): asking the builder to commit and push can fix it (`settleForAudit`).
   */
  worktree?: boolean;
}

/**
 * Run the project's audit command (security/dependency scan) in the builder's worktree. Like
 * the remote audit (`auditCommand`, `runner-audit.ts`), a result only counts for the PR head:
 * the worktree must be checked out at `head` and clean before and after the scan. When it isn't,
 * nothing is recorded (`pending`) and the security check says why.
 */
export async function runAudit(
  ctx: FactoryContext,
  command: string,
  cwd: string,
  head: string,
): Promise<AuditResult> {
  const [cmd, ...args] = command.split(/\s+/).filter(Boolean);
  if (!cmd) return { ok: true, detail: "no audit command" };
  if (!head) return { ok: false, detail: "the PR head is unknown", pending: true };
  const before = await checkoutState(ctx, cwd, head);
  if (before) return { ok: false, detail: before.detail, pending: true, worktree: before.worktree };
  try {
    const res = await ctx.exec(cmd, args, { cwd, timeoutMs: AUDIT_TIMEOUT_MS });
    const after = await checkoutState(ctx, cwd, head);
    // The audit itself changed the worktree: that is the audit command's doing, not the
    // builder's, so it isn't a reason to ask the builder to commit.
    if (after) return { ok: false, detail: `${after.detail} after the audit`, pending: true };
    if (res.notFound) return { ok: false, detail: `${cmd} is not installed` };
    if (res.timedOut) return { ok: false, detail: "the audit timed out" };
    // Redacted before the 300-char cut: half a token no longer matches its format.
    const tail = redactDetail(
      `${res.stdout}\n${res.stderr}`.trim().split(/\r?\n/).slice(-3).join(" "),
    ).slice(0, 300);
    return res.code === 0
      ? { ok: true, detail: `\`${command}\` passed` }
      : { ok: false, detail: tail || `exit ${res.code}` };
  } catch (error) {
    return { ok: false, detail: errorMessage(error) };
  }
}

/**
 * Why the worktree can't certify `head`: it isn't checked out there, or it has uncommitted
 * changes. The same reading as the remote guard (`auditCommand`), run before and after the scan.
 * `worktree` marks what the builder itself can fix by committing, pushing or checking out.
 */
async function checkoutState(
  ctx: FactoryContext,
  cwd: string,
  head: string,
): Promise<{ detail: string; worktree?: boolean } | null> {
  const rev = await ctx.exec("git", ["rev-parse", "--verify", "HEAD"], { cwd });
  if (rev.notFound)
    return { detail: "git is not installed, so the audit can't be tied to the PR head" };
  const actual = rev.stdout.trim();
  if (rev.code !== 0 || !actual) return { detail: "The builder's worktree is not a git checkout" };
  if (actual !== head)
    return {
      detail: `The builder's worktree is at ${actual.slice(0, 12)}, not the PR head ${head.slice(0, 12)}`,
      worktree: true,
    };
  const status = await ctx.exec("git", ["status", "--porcelain", "--untracked-files=normal"], {
    cwd,
  });
  if (status.code !== 0) return { detail: "The builder's worktree state could not be read" };
  return status.stdout.trim()
    ? { detail: "The builder's worktree has uncommitted changes", worktree: true }
    : null;
}
