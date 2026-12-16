import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Project,
  type ProviderInfo,
  type Session,
  Settings,
  type UserInput,
} from "@codeden/contracts";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import type { RunnerPort } from "../src/services/runner-port";
import { Outbox } from "../src/services/sessions/outbox";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { sampleSession } from "./helpers";

/**
 * Regression test for issue #134: an abandoned provider switch restores the role session it
 * retired, but `retire` stopped that session. The restored queue must be delivered, not left
 * waiting for the next message or wake (a Stop or a new message leaves no retry behind).
 */

const emptyMeta: StoredStartMeta = {
  workspaceMode: "repo_root",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

const provider = (id: string, models: string[]): ProviderInfo =>
  ({
    id,
    displayName: id,
    capabilities: { readOnly: true, reasoningEffort: true },
    models: models.map((m) => ({ id: m, label: m, efforts: [] })),
  }) as unknown as ProviderInfo;

const input: UserInput = { text: "queued", attachments: [], from: "user" };

/**
 * Abandon a provider switch while it retires the PM's session. With `queued` a message waits in
 * that session's queue; without it the session has nothing to hand over.
 */
async function abandonedSwitch({ queued = true }: { queued?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codeden-134-"));
  const database = openDatabase(join(dir, "coden.db"));
  const store = new EventStore(database.db);
  const repo = new SessionRepo(database.db, store);
  const outbox = new Outbox(database.db, store);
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
  if (queued) outbox.push(pm.id, input, "user");

  const sends: string[] = [];
  let enteredStop = () => {};
  const stopEntered = new Promise<void>((r) => (enteredStop = r));
  let releaseStop = () => {};
  const stopGate = new Promise<void>((r) => (releaseStop = r));
  const runner = {
    isConnected: () => true,
    runnerId: () => null,
    providers: () => [provider("opencode", ["a"]), provider("other", ["x"])],
    mcpProxyUrl: () => null,
    waitForConnection: async () => true,
    request: async (command: { name: string; input?: UserInput }) => {
      if (command.name === "session.stop") {
        enteredStop();
        await stopGate;
      }
      if (command.name === "session.send") sends.push(command.input?.text ?? "");
      return {};
    },
  } as unknown as RunnerPort;
  const sessions = new SessionService({
    repo,
    runner,
    outbox,
    launcher: { fail: () => {}, resume: () => {} },
    artifacts: {
      externalizeAttachments: (i: UserInput) => i,
      resolveAttachments: (i: UserInput) => i,
    },
    inbox: {
      list: () => [],
      close: () => {},
      dismissRequestsForSession: () => {},
    },
    tokens: { revokeSession: () => {} },
  } as unknown as SessionServiceDeps);
  const roles = new RoleSessions({
    db: database.db,
    repo,
    sessions,
    inbox: { list: () => [], close: () => ({}) as never },
    projects: { get: () => project } as never,
    settings: { get: () => settings },
    runner,
  });

  let abandoned = false;
  const switched = roles.fallBack(
    pm,
    {
      provider: "other",
      model: "x",
      fallback: { home: "opencode", homeModel: "a", until: null, limited: {} },
      ...(queued ? { first: { input, from: "user" as const } } : {}),
    },
    () => !abandoned,
  );
  // The switch is held while the role session is retired for the fallback.
  await stopEntered;
  // A Stop (or a new message) abandons it meanwhile: nothing will retry the turn.
  abandoned = true;
  releaseStop();
  await switched;
  return { sends, outbox, repo, pm, database };
}

describe("an abandoned provider switch that retired the role session", () => {
  it("delivers the restored queue instead of leaving the stopped session to wait", async () => {
    const e = await abandonedSwitch();

    await vi.waitFor(() => expect(e.sends).toEqual(["queued"]), { timeout: 5_000 });
    expect(e.outbox.count(e.pm.id)).toBe(0);
    expect(e.repo.find(e.pm.id)?.session.archivedAt).toBeNull();
    e.database.close();
  });

  it("leaves the restored session stopped when it had nothing queued", async () => {
    const e = await abandonedSwitch({ queued: false });

    expect(e.sends).toEqual([]);
    expect(e.repo.find(e.pm.id)?.session.status).toBe("stopped");
    expect(e.repo.find(e.pm.id)?.session.archivedAt).toBeNull();
    e.database.close();
  });
});
