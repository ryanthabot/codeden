import type { FactoryItem, FactoryLoop, Project } from "@codeden/contracts";
import { errorMessage } from "../errors";
import { baseBranchOf, type FactoryContext, pauseLoop, raiseInbox } from "./context";
import { failItem } from "./outcomes";
import { redactDetail } from "./redact";

/**
 * A revert that can't merge (§10.1, Merge): the default branch stays red, so the user hears it
 * once, clearly. Kept apart from `revert.ts` so the conflict and failure paths can use it without
 * import cycles.
 */

/**
 * Inbox id of a regression on the default branch, by the item whose merge broke it: raised when
 * the revert opens, updated when the revert can't merge, resolved once it merged and CI is green.
 */
export const regressionInboxId = (itemId: string) => `inbox:factory-regression:${itemId}`;

/** How the loop's pause reason starts while a regression holds it (then the merge's PR number). */
export const regressionPausePrefix = (branch: string) => `CI on ${branch} failed after merging #`;

/** How it starts once the revert merged but CI on the default branch still failed (`revert-watch.ts`). */
export const stillRedPausePrefix = (branch: string) =>
  `CI on ${branch} still fails after the automatic `;

/** How it starts once the revert can't merge or couldn't start (`revert-blocked.ts`, `revert-start.ts`). */
export const blockedPausePrefix = (branch: string) => `${branch} is red and the revert`;

/**
 * Whether the loop is paused by a regression, from any of its paths: the failure after a merge,
 * a revert whose CI on the default branch was red too, or a revert that can't merge. A pause for
 * another reason (a failure streak, the budget) is not one.
 */
export function isRegressionPause(reason: string | null | undefined, branch: string): boolean {
  if (!reason) return false;
  return (
    reason.startsWith(regressionPausePrefix(branch)) ||
    reason.startsWith(stillRedPausePrefix(branch)) ||
    reason.startsWith(blockedPausePrefix(branch))
  );
}

/** "#42": the merge a revert item undoes ("the merge" when its PR isn't on record). */
export function revertedName(ctx: FactoryContext, revert: FactoryItem): string {
  const original = revert.revertOf ? ctx.store.item(revert.revertOf) : undefined;
  return original?.pr ? `#${original.pr.number}` : "the merge";
}

/**
 * The revert can't merge (CI red on it too, conflicts no agent resolved, its checks failed, or
 * the agent writing it gave up): the revert item fails as stuck, the regression's inbox item
 * becomes "<branch> is red and the revert can't merge: <reason>", the revert PR says so, and the
 * loop pauses until the branch is green, which resumes it by itself (`resumeWhenGreen`). Never a
 * revise round, and never counted towards the pause.
 * `text` words the inbox item (and the item's reason) differently, e.g. for a revert that
 * couldn't start (`revert-start.ts`).
 */
export async function revertBlocked(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
  reason: string,
  text?: { title: string; body: string },
): Promise<FactoryLoop> {
  const branch = baseBranchOf(project);
  // The reason quotes an agent's error output, a check detail or the start failure: the item's
  // reason, the inbox item, the PR comment and the loop's pause reason all get the redacted form.
  const why = redactDetail(reason);
  const title = redactDetail(text?.title ?? `${blockedPausePrefix(branch)} can't merge: ${why}`);
  const next = failItem(ctx, loop, item, title, { kind: "stuck", countsAsFailure: false });
  const merged = revertedName(ctx, item);
  const revert = item.pr ? ` #${item.pr.number}` : "";
  raiseInbox(ctx, {
    id: regressionInboxId(item.revertOf ?? item.id),
    kind: "run_failed",
    notify: "failure",
    priority: "high",
    projectId: project.id,
    issue: item.issue,
    pr: item.pr,
    title,
    body: redactDetail(
      text?.body ??
        `CI on ${branch} failed after ${merged} merged, and the automatic revert${revert} can't merge: ${why}. The factory loop stays paused until ${branch} is green, then resumes by itself: fix or merge the revert yourself, or revert ${merged} by hand. You can also resume it yourself once ${branch} is green.`,
    ),
  });
  if (item.pr) {
    await ctx.github
      .comment(
        project.id,
        item.pr.number,
        `\`${branch}\` is red and the CodeDen factory can't merge this revert: ${why}. Its loop resumes by itself once \`${branch}\` is green; a person can also resume it sooner.`,
      )
      .catch((error: unknown) => ctx.log?.(`factory: comment: ${errorMessage(error)}`));
  }
  return pauseLoop(ctx, next, title, { inbox: false });
}
