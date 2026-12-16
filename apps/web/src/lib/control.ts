import type { EventEnvelope, ScorecardDays } from "@codeden/contracts";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useClient } from "./api";

/**
 * Query keys of the control page; the summary and the model scores are computed when read and
 * never stored.
 */
export const controlKeys = {
  summary: ["control", "summary"] as const,
  modelScores: (days: ScorecardDays) => ["control", "model-scores", days] as const,
};

/** Events that can change the summary: factory work, the inbox, sessions and PR projections. */
const CONTROL_EVENTS = new Set<string>([
  "factory.loop.updated",
  "factory.item.updated",
  "factory.digest.created",
  "inbox.created",
  "inbox.updated",
  "session.created",
  "session.updated",
  "github.synced",
  "pr.opened",
  "pr.updated",
  "pr.merged",
  "pr.closed",
]);

/** Refetch the open control page when something it summarizes changed. */
export function invalidateControl(queryClient: QueryClient, env: EventEnvelope): void {
  if (CONTROL_EVENTS.has(env.type)) {
    void queryClient.invalidateQueries({ queryKey: controlKeys.summary });
  }
}

/**
 * The control page's model scores over the last `days` (#20): accepted, sent back and failed
 * per provider and model across every project, refetched so finished work shows up.
 */
export function useControlModelScores(days: ScorecardDays) {
  const client = useClient();
  return useQuery({
    queryKey: controlKeys.modelScores(days),
    queryFn: () => client.control.modelScores(days),
    refetchInterval: 60_000,
    staleTime: 10_000,
  });
}
