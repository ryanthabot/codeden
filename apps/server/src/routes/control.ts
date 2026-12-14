import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { controlSummary } from "../services/control/gather";

/**
 * `/api/control`: the owner's one view across projects. `GET /summary` is the daily summary
 * (what went live today, what is stuck and why, what needs an answer), computed when read from
 * the factory's items and loops, the inbox, the sessions and the GitHub PR projection. It stores
 * nothing and replaces no per-project digest.
 */
export function controlRoutes(s: AppServices) {
  return new Hono().get("/summary", (c) => c.json(controlSummary(s)));
}
