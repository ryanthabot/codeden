import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Project,
  type ProviderInfo,
  type QueuedMessage,
  type Session,
  Settings,
} from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression test for issue #135: a switch abandoned right after it started the role's new
 * session archived that session in the DB but never stopped it on the runner, so its provider
 * process kept running with no role pointing at it.
 */

const provider = (id: string, models: string[]): ProviderInfo =>
  ({
    id,
    displayName: id,
    capabilities: { readOnly: true, reasoningEffort: true },
    models: models.map((m) => ({ id: m, label: m, efforts: [] })),
  }) as unknown as ProviderInfo;

const emptyMeta: StoredStartMeta = {
  workspaceMode: "repo_root",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

/**
 * A PM session on opencode/a; `fallBack` replaces it with a session on another provider. The
 * switch's `alive` turns false after the new session started, as when it is abandoned.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "codeden-135-"));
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
  const stopped: string[] = [];
  const restored: QueuedMessage[] = [];
  let started = 0;
  const late: QueuedMessage = {
    id: "q2",
    sessionId: "pm-2",
    input: { text: "sent during the switch", attachments: [], from: "user" },
    from: "user",
    createdAt: "2026-12-13T12:30:01.000Z",
  };
  const sessions = {
    isDelivering: () => false,
    stopKeepingQueue: async (id: string) => {
      stopped.push(id);
      if (id === pm.id) return [waiting];
      // A message that queued on the new session before the switch was abandoned.
      return id === "pm-2" ? [late] : [];
    },
    restoreQueued: (messages: QueuedMessage[]) => void restored.push(...messages),
    adoptQueued: () => {},
    update: async (id: string, req: Partial<Session>) => repo.update(id, (s) => ({ ...s, ...req })),
    start: async (request: { provider?: string; model?: string }) => {
      started += 1;
      const created: Session = {
        ...sampleSession,
        id: `pm-${started + 1}`,
        role: "pm",
        projectId: "p1",
        provider: request.provider ?? "opencode",
        model: request.model ?? null,
        status: "idle",
        cwd: dir,
        createdAt: "2026-12-13T12:30:00.000Z",
      };
      repo.create(created, emptyMeta);
      return { status: "started" };
    },
  };
  const providers = () => [provider("opencode", ["a"]), provider("other", ["x"])];
  const roles = new RoleSessions({
    db: db.db,
    repo,
    sessions: sessions as never,
    inbox: { list: () => [], close: () => {} } as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { isConnected: () => true, providers } as never,
  });
  return { db, repo, pm, waiting, late, roles, stopped, restored, started: () => started };
}

describe("a provider switch abandoned right after it started the new role session", () => {
  it("stops the started session on the runner and restores the old one", async () => {
    const e = setup();
    let checks = 0;
    // True before retiring and creating; false once the new session has started.
    const alive = () => {
      checks += 1;
      return checks <= 2;
    };
    const session = await e.roles.fallBack(
      e.pm,
      {
        provider: "other",
        model: "x",
        fallback: { home: "opencode", homeModel: "a", until: null, limited: {} },
      },
      alive,
    );
    expect(session).toBeUndefined();
    // The session the abandoned switch started must not keep running on the runner.
    expect(e.stopped).toContain("pm-2");
    // The role keeps its old session, with its queued message back; the one that queued on
    // the abandoned session comes back to the old conversation too, not to the archived one.
    expect(e.repo.find(e.pm.id)?.session.archivedAt).toBeNull();
    expect(e.restored).toEqual([e.waiting, { ...e.late, sessionId: e.pm.id }]);
    e.db.close();
  });
});
