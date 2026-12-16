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
 * Regression test for issue #135: a switch abandoned while the replacement role session was
 * starting archives that session in the DB and restores the old one, but must also stop it on
 * the runner (as the retirement path does), or its provider process keeps running with no role
 * pointing at it.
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
    providers: {
      pm: {
        provider: "opencode",
        model: "a",
        models: [{ provider: "other", model: "x" }],
      },
    },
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

  const stopped: string[] = [];
  const adopted: { id: string; messages: unknown[] }[] = [];
  const restored: QueuedMessage[] = [];
  const waiting: QueuedMessage = {
    id: "q1",
    sessionId: pm.id,
    input: { text: "queued", attachments: [], from: "user" },
    from: "user",
    createdAt: "2026-12-13T10:59:00.000Z",
  };
  let started = 0;
  let releaseStart = () => {};
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  let enteredResolve = () => {};
  const entered = new Promise<void>((resolve) => {
    enteredResolve = resolve;
  });
  const sessions = {
    isDelivering: () => false,
    stop: async (id: string) => void stopped.push(id),
    stopKeepingQueue: async (id: string) => {
      stopped.push(id);
      return id === pm.id ? [waiting] : ([] as QueuedMessage[]);
    },
    restoreQueued: (messages: QueuedMessage[]) => void restored.push(...messages),
    adoptQueued: (id: string, messages: unknown[]) => void adopted.push({ id, messages }),
    update: async (id: string, req: Partial<Session>) => repo.update(id, (s) => ({ ...s, ...req })),
    start: async (request: { provider?: string; model?: string }) => {
      started += 1;
      enteredResolve();
      await startGate;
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
  return {
    db,
    repo,
    pm,
    roles,
    waiting,
    stopped,
    adopted,
    restored,
    entered,
    releaseStart,
    started: () => started,
  };
}

describe("a switch abandoned while its role session starts", () => {
  it("stops the started session on the runner before restoring the old one", async () => {
    const e = setup();
    let alive = true;
    const replaced = e.roles.fallBack(
      e.pm,
      {
        provider: "other",
        model: "x",
        fallback: { home: "opencode", homeModel: "a", until: null, limited: {} },
      },
      () => alive,
    );
    // The replacement session is starting on the runner; the switch is abandoned meanwhile.
    await e.entered;
    alive = false;
    e.releaseStart();
    await expect(replaced).resolves.toBeUndefined();
    // pm-1 was retired, and pm-2, started just before the abandonment, stopped again.
    expect(e.stopped).toEqual(["pm-1", "pm-2"]);
    expect(e.repo.find("pm-2")?.session.archivedAt).not.toBeNull();
    expect(e.repo.find("pm-1")?.session.archivedAt).toBeNull();
    expect(e.restored).toEqual([e.waiting]);
    expect(e.adopted).toEqual([]);
    e.db.close();
  });
});
