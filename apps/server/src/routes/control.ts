import { ControlModelScoresQuery } from "@codeden/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { controlSummary } from "../services/control/gather";
import { controlModelScores } from "../services/control/model-scores";
import { queryOf } from "./validate";

/**
 * `/api/control`: the owner's one view across projects. `GET /summary` is the daily summary
 * (what went live today, what is stuck and why, what needs an answer), computed when read from
 * the factory's items and loops, the inbox, the sessions and the GitHub PR projection.
 * `GET /model-scores?days=7|30|90` (30 by default) aggregates every project's factory scorecard
 * by provider and model, builder and reviewer apart, so a weak model can be dropped from the
 * choices new work uses. Both store nothing and the summary replaces no per-project digest.
 */
export function controlRoutes(s: AppServices) {
  return new Hono()
    .get("/summary", (c) => c.json(controlSummary(s)))
    .get("/model-scores", queryOf(ControlModelScoresQuery), (c) =>
      c.json(controlModelScores(s, c.req.valid("query").days)),
    );
}
