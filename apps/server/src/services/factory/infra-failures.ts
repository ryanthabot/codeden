import type { FactoryItem } from "@codeden/contracts";

/**
 * What a failed item is and whether the loop puts it back by itself (§10.1). Kept apart from
 * the recovery step (`recover.ts`) so other parts of the loop (the hold) can read it without
 * importing the recovery itself.
 */

/** How many times the loop puts an item back after an infrastructure failure, at most. */
export const MAX_RECOVERIES = 3;

/** Prefix of the nudges that count recoveries. */
export const RECOVERED = "infra_";

/** Reasons of infrastructure failures recorded before `failureKind` existed. */
const LEGACY_REASONS = [
  /^The builder session (failed|is gone)/,
  /No CI reported on the head commit/,
  /CI never started on /,
];

/** Whether the item failed for a reason outside its code. */
export function isInfraFailure(item: FactoryItem): boolean {
  if (item.stage !== "failed") return false;
  if (item.failureKind) return item.failureKind === "infrastructure";
  return LEGACY_REASONS.some((re) => re.test(item.reason ?? ""));
}

/** How many times the loop already put the item back after an infrastructure failure. */
export function recoveries(item: FactoryItem): number {
  let n = 0;
  while (item.nudges[`${RECOVERED}${n + 1}`]) n++;
  return n;
}

/** An infrastructure failure the loop will still put back by itself. */
export function recoverable(item: FactoryItem): boolean {
  return isInfraFailure(item) && recoveries(item) < MAX_RECOVERIES;
}
