import type { EventEnvelope } from "@codeden/contracts";
import type { QueryClient } from "@tanstack/react-query";

/** Query keys of the control page; the summary is computed when read and never stored. */
export const controlKeys = {
  summary: ["control", "summary"] as const,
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
