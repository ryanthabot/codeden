import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CreateProjectResponse, SendOncePreview, SendOnceResult } from "@codeden/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startHarness, waitUntil } from "./support/harness";

/**
 * Send once (the control page, #24): one long instruction, split per project, checked, then
 * tracked to done. The preview is the confirm step; the send must start a real session per
 * part and return its id, and the send with its parts must stay readable in one place, with
 * each part's live session status, from the event log (so it survives a restart).
 */
describe("send once (control page): split, edit, send, track", () => {
  let h: Harness;
  let alphaId: string;
  let betaId: string;
  let alphaName: string;
  let betaName: string;

  beforeAll(async () => {
    h = await startHarness();
    alphaId = h.projectId;
    alphaName = h.server.services.projects.get(alphaId).name;
    // A second project, so one instruction spans two.
    const betaDir = join(h.home, "beta");
    mkdirSync(betaDir);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", betaDir, ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(betaDir, "README.md"), "# beta\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    const created = CreateProjectResponse.parse(
      (await h.api("POST", "/projects", { source: { type: "local", path: betaDir } })).body,
    );
    betaId = created.project.id;
    betaName = created.project.name;
  });

  afterAll(async () => {
    await h?.close();
  });

  const preview = (text: string) =>
    h
      .api("POST", "/orchestration/orchestrator/preview-send-once", { text })
      .then((r) => SendOncePreview.parse(r.body));

  const send = (previewId: string, parts: unknown[]) =>
    h
      .api("POST", "/orchestration/orchestrator/send-once", { previewId, parts })
      .then((r) => SendOnceResult.parse(r.body));

  it("splits one instruction per project and starts a tracked session for each part", async () => {
    const p = await preview(
      `In ${alphaName} fix the login bug.\nIn ${betaName} update the README.`,
    );
    expect(p.parts).toHaveLength(2);
    expect(p.parts.map((x) => x.projectId)).toEqual([alphaId, betaId]);
    expect(p.parts.every((x) => x.assigned)).toBe(true);

    const sent = await send(
      p.id,
      p.parts.map((x) => ({ projectId: x.projectId, projectName: x.projectName, text: x.text })),
    );
    expect(sent.items).toHaveLength(2);
    for (const item of sent.items) {
      expect(item.status).toBe("started");
      // The trackable id of the work this part became (#24): a real session's id.
      expect(item.sessionId, "each started part must return the session it started").toBeTruthy();
    }
    for (const item of sent.items) {
      if (!item.sessionId) continue;
      const detail = await h.detail(item.sessionId);
      expect(detail.session.projectId).toBe(item.projectId);
      expect(detail.session.startedBy.kind).toBe("user");
    }
  });

  it("reflects edits made to the parts before sending", async () => {
    const p = await preview(`In ${alphaName} tidy the imports.`);
    const edited = "Tidy the imports and remove the unused ones";
    const sent = await send(p.id, [{ projectId: alphaId, text: edited, title: "Import tidy-up" }]);
    expect(sent.items).toHaveLength(1);
    const item = sent.items[0];
    expect(item?.status).toBe("started");
    expect(item?.sessionId).toBeTruthy();
    const sessionId = item?.sessionId;
    if (!sessionId) return;
    const detail = await h.detail(sessionId);
    expect(detail.session.purpose).toContain("Import tidy-up");
    // The edited text is the session's first message, so the agent sees exactly what was
    // sent. The thread appears as the start launches in the background, so poll for it.
    await waitUntil(async () => {
      const current = await h.detail(sessionId);
      if (!current.session.rootThreadId) return undefined;
      const first = await h.api(
        "GET",
        `/sessions/${sessionId}/threads/${current.session.rootThreadId}/items?limit=10`,
      );
      return JSON.stringify(first.body).includes(edited) ? true : undefined;
    });
  });

  it("lists the send in one place, with each part's live status until it is done", async () => {
    const p = await preview(`In ${betaName} write the migration guide.`);
    const sent = await send(p.id, [
      { projectId: betaId, text: "Write the migration guide", title: "Migration guide" },
    ]);
    const sessionId = sent.items[0]?.sessionId;
    expect(sessionId).toBeTruthy();
    if (!sessionId) return;

    // The send is trackable after the response returns: one endpoint lists every send with
    // each part's live session status.
    const list = await h.api("GET", "/orchestration/orchestrator/send-once").then(
      (r) => r,
      () => null as null,
    );
    expect(
      list,
      "GET /orchestration/orchestrator/send-once must list sends with per-part progress",
    ).not.toBeNull();
    expect(list?.status).toBe(200);
    const records = (list?.body ?? []) as {
      id: string;
      parts: { sessionId: string | null; sessionStatus?: string }[];
    }[];
    const record = records.find((r) => r.parts.some((part) => part.sessionId === sessionId));
    expect(record, "the send just made is in the list").toBeTruthy();
    if (!record) return;
    const part = record.parts.find((x) => x.sessionId === sessionId);
    expect(part?.sessionStatus).toBeTruthy();

    // Progress is live: the part follows its session until it is done.
    await waitUntil(async () => (await h.detail(sessionId)).session.status === "idle");
    const afterTurn = await h.api("GET", "/orchestration/orchestrator/send-once");
    const partsAfter = ((afterTurn.body as { parts: unknown[] }[]) ?? []).flatMap((r) =>
      (r.parts as { sessionId: string | null; sessionStatus?: string }[]).filter(
        (x) => x.sessionId === sessionId,
      ),
    );
    expect(partsAfter[0]?.sessionStatus).toBe("idle");
    await h.api("POST", `/sessions/${sessionId}/stop`);
    const done = await h.api("GET", "/orchestration/orchestrator/send-once");
    const partsDone = ((done.body as { parts: unknown[] }[]) ?? []).flatMap((r) =>
      (r.parts as { sessionId: string | null; sessionStatus?: string }[]).filter(
        (x) => x.sessionId === sessionId,
      ),
    );
    expect(partsDone[0]?.sessionStatus).toBe("stopped");
  });

  it("flags unassigned parts and fails parts for a missing project, without guessing", async () => {
    const p = await preview(`In ${alphaName} fix the login bug.\nDo something vague.`);
    expect(p.parts).toHaveLength(2);
    expect(p.parts[1]).toMatchObject({ projectId: null, assigned: false });
    const sent = await send(p.id, [
      { projectId: alphaId, text: "Fix the login bug" },
      { projectId: null, text: "Do something vague." },
      { projectId: "p_missing", text: "Send this nowhere" },
    ]);
    expect(sent.items).toHaveLength(2);
    expect(sent.items[0]?.status).toBe("started");
    expect(sent.items[1]).toMatchObject({
      projectId: "p_missing",
      status: "failed",
      sessionId: null,
    });
    expect(sent.items[1]?.error).toContain("no longer exists");
    expect(sent.unassigned).toEqual([
      { text: "Do something vague.", reason: "No project assigned" },
    ]);

    const list = await h.api("GET", "/orchestration/orchestrator/send-once");
    expect(list.status).toBe(200);
    const records = list.body as {
      id: string;
      parts: { text: string; sessionStatus: string | null; status: string }[];
    }[];
    const record = records.find((r) => r.id === sent.batchId);
    expect(record, "the send is tracked under its batchId").toBeTruthy();
    expect(record?.parts.find((x) => x.text === "Do something vague.")).toMatchObject({
      status: "unassigned",
      sessionStatus: null,
    });
    expect(record?.parts.find((x) => x.text === "Send this nowhere")).toMatchObject({
      status: "failed",
    });
  });

  it("refuses to send an unknown or already-sent preview", async () => {
    const unknown = await h.api("POST", "/orchestration/orchestrator/send-once", {
      previewId: "so_missing",
      parts: [{ projectId: alphaId, text: "Never sent" }],
    });
    expect(unknown.status).toBe(404);

    const p = await preview(`In ${alphaName} send this exactly once.`);
    const sent = await h.api("POST", "/orchestration/orchestrator/send-once", {
      previewId: p.id,
      parts: [{ projectId: alphaId, text: "Send this exactly once" }],
    });
    expect(sent.status).toBe(200);
    const again = await h.api("POST", "/orchestration/orchestrator/send-once", {
      previewId: p.id,
      parts: [{ projectId: alphaId, text: "Send this exactly once" }],
    });
    expect(again.status).toBe(404);
  });

  it("persists the send in the event log, so tracking survives a restart", async () => {
    const p = await preview(`In ${alphaName} check the icons.`);
    await send(p.id, [{ projectId: alphaId, text: "Check the icons", title: "Icon check" }]);
    const events = h.server.services.store.listAfter(0);
    expect(
      events.some((e) => e.type.startsWith("send_once")),
      "the send must be a persisted event, not an in-memory response",
    ).toBe(true);
  });
});
