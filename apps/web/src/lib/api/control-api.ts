import { ControlModelScores, type ScorecardDays } from "@codeden/contracts";
import type { Fetcher } from "./http";

/** `/api/control`: the owner's one view across projects. */
export interface ControlApi {
  /** Model scores across every project over the last `days`, builder and reviewer apart. */
  modelScores(days: ScorecardDays): Promise<ControlModelScores>;
}

export function httpControlApi(http: Fetcher): ControlApi {
  return {
    modelScores: (days) =>
      http.get(`/control/model-scores?days=${days}`, (v) => ControlModelScores.parse(v)),
  };
}
