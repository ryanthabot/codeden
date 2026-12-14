import { describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import type { EventStore } from "../src/events/store";
import { SendOnceService } from "../src/services/orchestration/send-once";
import type { ProjectService } from "../src/services/projects/project-service";
import type { SessionService } from "../src/services/sessions/session-service";

/**
 * Send once start mapping (#24) with scripted sessions: every `StartSessionResponse` outcome
 * becomes the right result item and persisted record part, a conflict is recorded through
 * the conflicts service (as `POST /api/sessions` does), and a consumed preview cannot be
 * sent twice. The live end-to-end flow is `send-once.test.ts` (Fake provider harness).
 */
describe("send once service: start outcomes, consumed previews", () => {
  const appended: { type: string; payload: unknown }[] = [];
  const store = {
    append: (events: { type: string; payload: unknown }[]) => appended.push(...events),
  } as unknown as EventStore;

  const recorded: unknown[] = [];
  const conflicts = {
    record: (req: unknown, existing: unknown) => {
      recorded.push({ req, existing });
      return { id: "conflict:99" };
    },
    get: () => {
      throw new Error("no conflict");
    },
  };

  const sessions = {
    start: async (req: { purpose: string; projectId: string }) => {
      switch (req.purpose) {
        case "Started part":
          return { status: "started", sessionId: "s-started" };
        case "Queued part":
          return { status: "queued", sessionId: "s-queued", behind: ["s0"] };
        case "Conflict part":
          return { status: "conflict", existing: [{ id: "s0" }] };
        case "Skipped part":
          return { status: "skipped" };
        case "Boom part":
          throw new Error("runner exploded");
        default:
          throw new Error(`unexpected purpose ${req.purpose}`);
      }
    },
  } as unknown as SessionService;

  const projects = {
    list: () => [{ id: "p1", name: "Shop", archivedAt: null }],
    get: (id: string) => {
      if (id !== "p1") throw new Error("no such project");
      return { id: "p1", name: "Shop", archivedAt: null };
    },
  } as unknown as ProjectService;

  const service = new SendOnceService({
    db: {} as Db,
    store,
    sessions,
    projects,
    repo: { find: () => undefined } as never,
    conflicts: conflicts as never,
  });

  it("maps started, queued, conflict, skipped, failed and missing-project outcomes", async () => {
    const preview = service.preview("In Shop do everything");
    const result = await service.send(preview.id, [
      { projectId: "p1", text: "start it", title: "Started part" },
      { projectId: "p1", text: "queue it", title: "Queued part" },
      { projectId: "p1", text: "conflict it", title: "Conflict part" },
      { projectId: "p1", text: "skip it", title: "Skipped part" },
      { projectId: "p1", text: "boom it", title: "Boom part" },
      { projectId: "p-missing", text: "nowhere to send this" },
      { projectId: null, text: "no project picked" },
    ]);

    expect(result.batchId).toBeTruthy();
    expect(result.items.map((i) => [i.status, i.sessionId, i.conflictId, i.link])).toEqual([
      ["started", "s-started", null, "/sessions/s-started"],
      ["queued", "s-queued", null, "/sessions/s-queued"],
      ["conflict", null, "conflict:99", "/inbox?item=conflict:99"],
      ["skipped", null, null, null],
      ["failed", null, null, null],
      ["failed", null, null, null],
    ]);
    expect(result.items[4]?.error).toContain("runner exploded");
    expect(result.items[5]?.error).toContain("no longer exists");
    expect(result.unassigned).toEqual([
      { text: "no project picked", reason: "No project assigned" },
    ]);
    // The conflict went through the conflicts service with the exact start request.
    expect(recorded).toHaveLength(1);

    expect(appended).toHaveLength(1);
    expect(appended[0]?.type).toBe("send_once.created");
    const record = (
      appended[0]?.payload as { record: { id: string; parts: { outcome: string }[] } } | undefined
    )?.record;
    expect(record?.id).toBe(result.batchId);
    expect(record?.parts.map((p) => p.outcome)).toEqual([
      "started",
      "queued",
      "conflict",
      "skipped",
      "failed",
      "failed",
      "unassigned",
    ]);
  });

  it("refuses an unknown preview and a preview that was already sent", async () => {
    await expect(
      service.send("so_missing", [{ projectId: "p1", text: "x" }]),
    ).rejects.toMatchObject({
      status: 404,
      code: "preview_not_found",
    });
    const preview = service.preview("In Shop once only");
    await service.send(preview.id, [{ projectId: "p1", text: "start it", title: "Started part" }]);
    await expect(
      service.send(preview.id, [{ projectId: "p1", text: "again", title: "Started part" }]),
    ).rejects.toMatchObject({ status: 404, code: "preview_not_found" });
  });
});
