import type { FactoryContext } from "./context";
import { redactStoredVerdict } from "./redact";

/**
 * Redact the review verdicts stored before `submitReview` redacted them (#160): a verdict saved
 * by an earlier version still holds whatever its reviewer quoted, and everything that reads the
 * item's `review` afterwards (the panel, the revise and integration prompts, the follow-up
 * issues) would keep passing it on. Each item whose stored review still holds raw text gets a
 * normal item update with the redacted verdict: the log stays append-only, and a replay of it
 * ends in the same safe review. An already-redacted verdict comes out identical and is left
 * alone, so running this again changes nothing. Returns how many items were repaired.
 */
export function redactStoredReviews(ctx: FactoryContext): number {
  let repaired = 0;
  for (const item of ctx.store.itemsWithReview()) {
    if (!item.review) continue;
    const review = redactStoredVerdict(item.review);
    if (JSON.stringify(review) === JSON.stringify(item.review)) continue;
    ctx.store.updateItem(item.id, (i) => ({ ...i, review }), { touch: false });
    repaired++;
  }
  if (repaired > 0) ctx.log?.(`factory: redacted ${repaired} review verdicts stored before`);
  return repaired;
}
