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
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression test for issue #278: while a failed role start is recovered (moved to another
 * model of the same provider), another caller may replace the role (a settings move retires
 * and archives the session). The recovery must hand back the role's current session, never
 * the one that was retired meanwhile: sending to it is refused as archived.
 */

const now = Date.parse("2026-12-16T12:00:00.000Z");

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
  const dir = mkdtempSync(join(tmpdir(), "codeden-278-"));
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
    input: { text: "the user's message", attachments: [], from: "user" },
    from: "user",
    createdAt: "2026-12-16T11:30:00.000Z",
  };
  const adopted: { id: string; messages: unknown[] }[] = [];
  let started = 0;
  let roles: RoleSessions;

  const sessions = {
    isDelivering: () => false,
    stop: async () => {},
    stopKeepingQueue: async () => [waiting],
    restoreQueued: () => {},
    adoptQueued: (id: string, messages: unknown[]) => void adopted.push({ id, messages }),
    configuredProvider: () => settings.providers.pm.provider,
    update: async (id: string, req: Partial<Session>) => {
      // Another caller moves the role to another provider while the failed start is moved to
      // another model of the same one: the session is retired and archived.
      if (id === pm.id) {
        settings.providers.pm.provider = "other";
        await roles.applyProviderSettings();
      }
      return repo.update(id, (s) => ({ ...s, ...req }));
    },
    start: async (request: { provider?: string; model?: string }) => {
      started += 1;
      const created: Session = {
        ...sampleSession,
        id: `pm-${started + 1}`,
        role: "pm",
        projectId: "p1",
        provider: request.provider ?? settings.providers.pm.provider,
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
    list: () => [],
    find: () => undefined,
    put: () => {},
    close: () => {},
  };
  let switcher: RoleLimitSwitch;
  roles = new RoleSessions({
    db: db.db,
    repo,
    sessions: sessions as never,
    inbox: inbox as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { isConnected: () => true, providers } as never,
    onStartFailed: (session) => switcher.startFailed(session),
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
    // Only the same provider is ready: the failed start moves to another of its models.
    ready: async () => ["opencode"],
    timezone: () => "UTC",
    now: () => now,
  });
  return { db, repo, roles, pm, adopted };
}

describe("a role start recovery racing a role replacement (issue #278)", () => {
  it("returns the role's current session, not one retired meanwhile", async () => {
    const e = setup();
    const session = await e.roles.ensure("pm", "p1");
    // The settings move retired pm-1 and started pm-2; the recovery must not hand pm-1 back.
    expect(session.archivedAt ?? null).toBeNull();
    expect(session.id).not.toBe(e.pm.id);
    expect(e.repo.get(e.pm.id).archivedAt).toBeTruthy();
    e.db.close();
  });
});
