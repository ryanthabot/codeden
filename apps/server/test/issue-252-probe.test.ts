import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEventToNewEvent,
  type InboxItem,
  type Project,
  type ProviderInfo,
  type QueuedMessage,
  type Session,
  Settings,
} from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression tests for issue #252: a PM whose session failed to start is moved to another
 * ready provider on its next use (the message that waited goes there), or the owner gets one
 * inbox item saying what to fix when no provider can take it.
 */

const now = Date.parse("2026-12-16T12:00:00.000Z");

const provider = (id: string, models: string[]): ProviderInfo =>
  ({
    id,
    displayName: id === "opencode" ? "OpenCode" : "Other",
    capabilities: { readOnly: true, reasoningEffort: true },
    models: models.map((m) => ({ id: m, label: m, efforts: [] })),
  }) as unknown as ProviderInfo;

const emptyMeta: StoredStartMeta = {
  workspaceMode: "repo_root",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

function setup(opts: { ready: string[] }) {
  const dir = mkdtempSync(join(tmpdir(), "codeden-252-"));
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
  const settings = Settings.parse({ providers: { pm: { provider: "opencode", model: "a" } } });
  const providers = () => [provider("opencode", ["a", "b"]), provider("other", ["x"])];
  // The PM failed before its first turn: nothing started on opencode.
  const pm: Session = {
    ...sampleSession,
    id: "pm-1",
    role: "pm",
    projectId: "p1",
    provider: "opencode",
    model: "a",
    status: "failed",
    rootThreadId: "t1",
    cwd: dir,
    createdAt: "2026-12-16T11:00:00.000Z",
  };
  repo.create(pm, { ...emptyMeta, roleProvider: "opencode" });
  const waiting: QueuedMessage = {
    id: "q1",
    sessionId: pm.id,
    input: { text: "the wake-up", attachments: [], from: "codeden" },
    from: "codeden",
    createdAt: "2026-12-16T11:30:00.000Z",
  };
  const adopted: { id: string; messages: unknown[] }[] = [];
  const items: InboxItem[] = [];
  let started = 0;
  const sessions = {
    isDelivering: () => false,
    stop: async () => {},
    stopKeepingQueue: async () => [waiting],
    restoreQueued: () => {},
    adoptQueued: (id: string, messages: unknown[]) => void adopted.push({ id, messages }),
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
        createdAt: "2026-12-16T12:00:00.000Z",
      };
      repo.create(created, emptyMeta);
      return { status: "started" };
    },
  };
  const inbox = {
    list: (query?: { sessionId?: string }) =>
      items.filter((i) => !query?.sessionId || i.sessionId === query.sessionId),
    find: (id: string) => items.find((i) => i.id === id),
    put: (item: InboxItem) => {
      const at = items.findIndex((i) => i.id === item.id);
      if (at >= 0) items[at] = item;
      else items.push(item);
    },
    close: () => {},
  };
  let switcher: RoleLimitSwitch | undefined;
  const roles = new RoleSessions({
    db: db.db,
    repo,
    sessions: sessions as never,
    inbox: inbox as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { isConnected: () => true, providers } as never,
    onStartFailed: (session) => switcher?.startFailed(session) ?? Promise.resolve(undefined),
    now: () => now,
  });
  switcher = new RoleLimitSwitch({
    store: { append: () => {} } as never,
    repo,
    roles,
    inbox: inbox as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { providers } as never,
    sessions: sessions as never,
    providerMessage: (id) =>
      id === "opencode" ? "OpenCode is not signed in: run `opencode auth login`" : null,
    ready: async () => opts.ready,
    timezone: () => "UTC",
    now: () => now,
  });
  return { db, store, repo, roles, pm, waiting, adopted, items };
}

describe("a PM whose session could not start (issue #252)", () => {
  it("moves to another ready provider on the next use and takes the waiting message", async () => {
    const e = setup({ ready: ["opencode", "other"] });
    const session = await e.roles.ensure("pm", "p1");
    expect(session.provider).toBe("other");
    expect(session.id).not.toBe(e.pm.id);
    // The message that waited on the failed session goes to the new one.
    expect(e.adopted).toEqual([{ id: session.id, messages: [e.waiting] }]);
    expect(e.items).toEqual([]);
    e.db.close();
  });

  it("keeps the failed session and says once what to fix when no provider is ready", async () => {
    const e = setup({ ready: [] });
    const first = await e.roles.ensure("pm", "p1");
    const second = await e.roles.ensure("pm", "p1");
    expect(first.id).toBe(e.pm.id);
    expect(second.id).toBe(e.pm.id);
    expect(e.adopted).toEqual([]);
    // One item per failing provider, not one per wake.
    expect(e.items.length).toBe(1);
    expect(e.items[0]?.title).toContain("OpenCode");
    expect(e.items[0]?.body).toContain("opencode auth login");
    e.db.close();
  });

  it("leaves a session that already ran a turn to that turn's failure", async () => {
    const e = setup({ ready: ["opencode", "other"] });
    e.store.append([
      agentEventToNewEvent(e.pm.id, { type: "turn.started", threadId: "t1", turnId: "u1" }),
    ]);
    e.repo.update(e.pm.id, (s) => ({ ...s, status: "failed" }));
    const session = await e.roles.ensure("pm", "p1");
    expect(session.id).toBe(e.pm.id);
    expect(e.adopted).toEqual([]);
    e.db.close();
  });
});
