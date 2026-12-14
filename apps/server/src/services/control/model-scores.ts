import type {
  ControlModelScore,
  ControlModelScores,
  FactoryItem,
  FactoryScorecardRow,
  ScorecardAgent,
  ScorecardDays,
} from "@codeden/contracts";
import type { AppServices } from "../container";
import { scorecard, scorecardOutcome } from "../factory/scorecard";

/**
 * The control page's model scores (#20): the existing factory scorecard counting, run over
 * every project's items at once, so each provider and model's accepted, sent back and failed
 * work adds up across projects with the builder and reviewer sides kept apart. Read on demand;
 * nothing is stored and no second tracking pipeline is built.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A scorecard row as the control page's model score: who, and accepted / sent back / failed. */
function toScore(row: FactoryScorecardRow, agent: ScorecardAgent): ControlModelScore {
  return {
    provider: agent.provider,
    model: agent.model,
    finished: row.finished,
    accepted: row.merged,
    sentBack: row.reviseRounds,
    failed: row.failed,
    firstPass: row.firstPass,
    reverted: row.reverted,
  };
}

/**
 * The model scores over `items` (every project's, any stage) for the `days` before `now`.
 * Rows come only from finished work, so a model with none has no row at all (no data, not zero
 * failures), and a reviewer row without an agent review is left out: it names no model.
 */
export function aggregateModelScores(
  items: readonly FactoryItem[],
  facts: { models: ReadonlyMap<string, string | null> },
  now: Date,
  days: ScorecardDays,
): ControlModelScores {
  const card = scorecard(
    "control",
    [...items],
    { models: facts.models, costs: new Map() },
    now,
    days,
  );
  const end = now.getTime();
  const since = Date.parse(card.since);
  const projects = new Set(
    items.filter((i) => scorecardOutcome(i, since, end) !== null).map((i) => i.projectId),
  );
  return {
    days,
    since: card.since,
    projects: projects.size,
    finished: card.finished,
    builders: card.builders.flatMap((r) => (r.builder ? [toScore(r, r.builder)] : [])),
    reviewers: card.reviewers.flatMap((r) => (r.reviewer ? [toScore(r, r.reviewer)] : [])),
  };
}

/**
 * `GET /api/control/model-scores`: every project's items in the window and the models of the
 * counted builder and reviewer sessions (`SessionRepo.modelsOf`), then the aggregation.
 */
export function controlModelScores(s: AppServices, days: ScorecardDays): ControlModelScores {
  const now = s.factory.ctx.now();
  const end = now.getTime();
  const since = end - days * DAY_MS;
  const counted = s.projects
    .list()
    .flatMap((p) => s.factory.data.items(p.id))
    .filter((i) => scorecardOutcome(i, since, end) !== null);
  const models = s.factory.ctx.repo.modelsOf(
    counted.flatMap((i) =>
      [i.builderSessionId, i.reviewerSessionId].filter((id): id is string => id !== null),
    ),
  );
  return aggregateModelScores(counted, { models }, now, days);
}
