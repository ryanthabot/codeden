import {
  type ControlNeedsAnswer,
  type ControlProject,
  type ControlStuck,
  ControlSummary,
  type ControlWentLive,
  inboxWaitsOnYou,
} from "@codeden/contracts";
import type { FactoryApi } from "../factory-api";
import type { MockWorld } from "./world";

const dayOf = (iso: string | null | undefined): string | null =>
  iso ? new Date(iso).toLocaleDateString("en-CA") : null;

/** The control page's summary from the mock world and the demo factory statuses. */
export async function mockControlSummary(
  world: MockWorld,
  factory: FactoryApi,
): Promise<ControlSummary> {
  const now = new Date();
  const day = now.toLocaleDateString("en-CA");
  const projects = world.snapshot.projects.filter((p) => !p.archivedAt);
  const statuses = await Promise.all(projects.map((p) => factory.status(p.id).catch(() => null)));
  const entries: ControlProject[] = [];
  projects.forEach((project, i) => {
    const status = statuses[i];
    const wentLive: ControlWentLive[] = [];
    const stuck: ControlStuck[] = [];
    const needsAnswer: ControlNeedsAnswer[] = [];
    if (status) {
      const seen = new Set<string>();
      for (const item of [...status.viewRecent, ...status.recent]) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (dayOf(item.mergedAt) !== day) continue;
        wentLive.push({
          source: "factory",
          title: item.title,
          itemId: item.id,
          sessionId: item.sessionId,
          pr: item.pr,
          issue: item.issue,
          reverted: item.stage === "reverted",
          at: item.mergedAt,
        });
      }
      if (status.loopState === "paused" && status.pausedReason) {
        stuck.push({
          source: "loop",
          title: `${project.name}: factory paused`,
          reason: status.pausedReason,
          itemId: null,
          sessionId: null,
          pr: null,
          issue: null,
          inboxItemId: null,
        });
      }
      for (const item of status.viewRecent) {
        if (item.stage !== "failed" && item.stage !== "escalated") continue;
        stuck.push({
          source: "factory",
          title: item.title,
          reason:
            item.reason ?? (item.stage === "escalated" ? "Needs your merge" : "The work failed"),
          itemId: item.id,
          sessionId: item.sessionId,
          pr: item.pr,
          issue: item.issue,
          inboxItemId: null,
        });
      }
    }
    for (const item of world.snapshot.inbox) {
      if (item.status !== "open" || item.projectId !== project.id) continue;
      if (inboxWaitsOnYou(item)) {
        needsAnswer.push({
          inboxItemId: item.id,
          kind: item.kind,
          title: item.title,
          reason: item.body?.split("\n").find(Boolean) ?? null,
          sessionId: item.sessionId,
          pr: item.pr,
          issue: item.issue,
          createdAt: item.createdAt,
        });
      } else if (
        (item.kind === "run_failed" && item.notify !== "factory") ||
        item.kind === "pr_review"
      ) {
        stuck.push({
          source: "session",
          title: item.title,
          reason: item.body?.split("\n").find(Boolean) ?? "Ready for you",
          sessionId: item.sessionId,
          pr: item.pr,
          issue: item.issue,
          inboxItemId: item.id,
          itemId: null,
        });
      }
    }
    if (wentLive.length + stuck.length + needsAnswer.length > 0) {
      entries.push({
        projectId: project.id,
        projectName: project.name,
        wentLive,
        stuck,
        needsAnswer,
      });
    }
  });
  return ControlSummary.parse({ day, generatedAt: now.toISOString(), projects: entries });
}
