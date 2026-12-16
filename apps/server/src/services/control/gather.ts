import type { ConflictRecord, ControlSummary, FactoryItem } from "@codeden/contracts";
import type { AppServices } from "../container";
import { needsYouItems } from "../factory/digest";
import { prInboxIds } from "../factory/merge";
import { localDay } from "../factory/policy";
import { specInboxId } from "../factory/spec-approval";
import { lastMergeReverted } from "../factory/stats";
import { buildControlSummary } from "./summary";

/**
 * The control page's summary for the whole server: what the route returns. It gathers only what
 * already exists (the factory's items and loops, the inbox, the sessions, the GitHub PR
 * projection) and hands it to the pure aggregation in `summary.ts`.
 */
export function controlSummary(s: AppServices): ControlSummary {
  const now = new Date();
  const projects = s.projects.list();
  const inbox = s.inbox.list({ status: "open" });
  return buildControlSummary({
    day: localDay(now),
    now,
    projects: projects.map((p) => ({ id: p.id, name: p.name })),
    factory: (projectId) => {
      const loop = s.factory.data.loop(projectId);
      return {
        items: s.factory.data.items(projectId).map((item: FactoryItem) => ({
          id: item.id,
          title: item.title,
          mergedAt: item.mergedAt,
          reverted: lastMergeReverted(item),
          pr: item.pr,
          issue: item.issue,
          sessionId: item.builderSessionId,
          stage: item.stage,
          note: item.note,
          mergeSha: item.mergeSha,
          checks: item.checks,
        })),
        needsYou: needsYouItems(s.factory.ctx, projectId).map(({ item, need }) => ({
          itemId: item.id,
          title: item.title,
          need,
          reason: item.reason,
          pr: item.pr,
          issue: item.issue,
          sessionId: item.builderSessionId,
          inboxIds: [...prInboxIds(item.id), specInboxId(item.id)],
        })),
        loop: {
          state: loop?.state ?? "idle",
          pausedReason: loop?.state === "paused" ? loop.pausedReason : null,
        },
        pausedItemOpen: s.inbox.find(`inbox:factory-paused:${projectId}`)?.status === "open",
      };
    },
    inbox,
    conflicts: s.orchestration.conflicts.list({}).map((c: ConflictRecord) => ({
      id: c.id,
      projectId: c.projectId,
      status: c.status,
      purpose: c.request.purpose,
      createdAt: c.createdAt,
    })),
    sessions: s.sessionRepo.list(),
    prs: projects
      .filter((p) => p.kind === "github")
      .flatMap((p) => s.github.listPrs(p.id, "closed", 1000)),
  });
}
