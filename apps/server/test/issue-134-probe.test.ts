import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Project, type QueuedMessage, type Session, Settings } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression test for issue #134: a provider switch abandoned after the role session was
 * retired restores it (unarchived, its queued messages put back), but `retire` stopped it and
 * nothing starts it again. The restored messages then wait silently. Restoring must deliver
 * them, as a failure never stops silently nor loses queued work.
 */

const emptyMeta: StoredStartMeta = {
  workspaceMode: "repo_root",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

/** The statuses SessionService.flushOutbox delivers for. */
const FLUSHABLE = new Set(["idle", "interrupted", "failed"]);

const settle = () => new Promise((r) => setTimeout(r, 20));

function setup(opts: { queued?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codeden-134-"));
  const db = openDatabase(join(dir, "codeden.db"));
  const store = new EventStore(db.db);
  const repo = new SessionRepo(db.db, store);
  const project = {
    id: "p1",
    name: "Widgets",
    slug: "widgets",
    path: dir,
    defaultProvider: null,
    defaultModel: null,
    defaultEffort: null,
    archivedAt: null,
  } as unknown as Project;
  const settings = Settings.parse({
    providers: { pm: { provider: "opencode", model: "a" } },
  });
  const pm: Session = {
    ...sampleSession,
    id: "pm-1",
    role: "pm",
    projectId: "p1",
    provider: "opencode",
    model: "a",
    status: "idle",
    rootThreadId: "t1",
    cwd: dir,
    createdAt: "2026-12-13T11:00:00.000Z",
  };
  repo.create(pm, emptyMeta);

  const waiting: QueuedMessage = {
    id: "q1",
    sessionId: pm.id,
    input: { text: "queued", attachments: [], from: "user" },
    from: "user",
    createdAt: "2026-12-13T11:59:00.000Z",
  };
  const queue = new Map<string, QueuedMessage[]>([[pm.id, opts.queued === false ? [] : [waiting]]]);
  const delivered: QueuedMessage[] = [];
  const adopted: unknown[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let enteredResolve = () => {};
  const entered = new Promise<void>((r) => {
    enteredResolve = r;
  });
  const sessions = {
    isDelivering: () => false,
    stopKeepingQueue: async (id: string) => {
      const taken = queue.get(id) ?? [];
      queue.set(id, []);
      enteredResolve();
      await gate;
      // What SessionService.stop leaves of a session that had not finished.
      repo.update(id, (s) => ({ ...s, status: "stopped" }));
      return taken;
    },
    restoreQueued: (messages: QueuedMessage[]) => {
      for (const message of messages) {
        queue.set(message.sessionId, [...(queue.get(message.sessionId) ?? []), message]);
      }
    },
    adoptQueued: (_id: string, messages: unknown) => void adopted.push(messages),
    update: async (id: string, req: Partial<Session>) => repo.update(id, (s) => ({ ...s, ...req })),
    // What the real one does with a waiting queue: only a settled session sends it.
    flushOutbox: async (id: string) => {
      if (!FLUSHABLE.has(repo.get(id).status)) return;
      const next = (queue.get(id) ?? []).shift();
      if (next) delivered.push(next);
    },
    // This path starts no new session.
    start: async () => {
      throw new Error("no new session is started");
    },
  };
  const roles = new RoleSessions({
    db: db.db,
    repo,
    sessions: sessions as never,
    inbox: { list: () => [], close: () => {} } as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { isConnected: () => true, providers: () => [] } as never,
  });
  return { db, repo, roles, pm, waiting, delivered, adopted, entered, release };
}

describe("restoring a role session after an abandoned switch", () => {
  it("delivers the restored queue instead of leaving the stopped session silent", async () => {
    const e = setup();
    let alive = true;
    const switching = e.roles.fallBack(
      e.pm,
      {
        provider: "other",
        model: "x",
        fallback: { home: "opencode", homeModel: "a", until: null, limited: {} },
      },
      () => alive,
    );
    // The switch is abandoned (a Stop, a new message or its timeout) while the session is
    // being retired for the fallback.
    await e.entered;
    alive = false;
    e.release();
    expect(await switching).toBeUndefined();
    await settle();
    expect(e.repo.find(e.pm.id)?.session.archivedAt).toBeNull();
    expect(e.adopted).toEqual([]);
    expect(e.delivered).toEqual([e.waiting]);
    e.db.close();
  });

  it("leaves the restored session stopped when it had nothing queued", async () => {
    const e = setup({ queued: false });
    let alive = true;
    const switching = e.roles.fallBack(
      e.pm,
      {
        provider: "other",
        model: "x",
        fallback: { home: "opencode", homeModel: "a", until: null, limited: {} },
      },
      () => alive,
    );
    await e.entered;
    alive = false;
    e.release();
    expect(await switching).toBeUndefined();
    await settle();
    expect(e.repo.find(e.pm.id)?.session.archivedAt).toBeNull();
    expect(e.repo.find(e.pm.id)?.session.status).toBe("stopped");
    expect(e.delivered).toEqual([]);
    e.db.close();
  });
});
