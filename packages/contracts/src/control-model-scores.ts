import { z } from "zod";
import { ProviderId, Timestamp } from "./common";
import { ScorecardDays } from "./factory-scorecard";

/**
 * The control page's model scores (§10.1, #20): accepted, sent back and failed work per
 * provider and model, aggregated over every project's factory items, builder and reviewer
 * kept apart, so a weak model can be dropped from the choices new work uses
 * (`Settings.models.hidden`). It is the existing scorecard counting over all projects, not a
 * second tracking pipeline, and nothing is stored.
 */

/** `GET /api/control/model-scores?days=30`: the window, 30 days by default. */
export const ControlModelScoresQuery = z.object({
  days: z.coerce.number().pipe(ScorecardDays).default(30),
});
export type ControlModelScoresQuery = z.infer<typeof ControlModelScoresQuery>;

/** One provider and model's scores over the window. */
export const ControlModelScore = z.object({
  provider: ProviderId,
  /** The model its sessions ran; null: the provider's default (none was reported). */
  model: z.string().min(1).nullable(),
  /** Work that finished in the window: `accepted` + `failed`. */
  finished: z.int().nonnegative(),
  /** Merged in the window, including merges reverted since (see `reverted`). */
  accepted: z.int().nonnegative(),
  /** Revise rounds over the finished work: a review asked for changes, or a check failed. */
  sentBack: z.int().nonnegative(),
  /** Failed in the window because of its own work, without a merge. */
  failed: z.int().nonnegative(),
  /** Merged without a single revise round and not reverted. */
  firstPass: z.int().nonnegative(),
  /** Merges reverted because CI on the default branch failed after them. */
  reverted: z.int().nonnegative(),
});
export type ControlModelScore = z.infer<typeof ControlModelScore>;

/**
 * `GET /api/control/model-scores`: every project's finished factory work in the window,
 * summed per provider and model. A model with no finished work has no row (no data, rather
 * than zero failures), and work without an agent review has no reviewer row.
 */
export const ControlModelScores = z.object({
  days: ScorecardDays,
  /** Start of the window (`days` before the response was built). */
  since: Timestamp,
  /** Projects with finished work in the window. */
  projects: z.int().nonnegative(),
  /** Work that finished in the window, over both lists. */
  finished: z.int().nonnegative(),
  /** By builder: provider and model. */
  builders: z.array(ControlModelScore),
  /** By reviewer: provider and model. */
  reviewers: z.array(ControlModelScore),
});
export type ControlModelScores = z.infer<typeof ControlModelScores>;
