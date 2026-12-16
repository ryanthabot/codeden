import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Project,
  type ProviderInfo,
  type QueuedMessage,
  type RawEventEnvelope,
  type Session,
  Settings,
  type UserInput,
} from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression tests for issue #98: the switch timeout releases the failed turn to the automatic
 * retry, but the abandoned switch's `fallBack` keeps running. Once it finishes it must not
 * continue the failed turn on the new session as well: the turn would be continued twice.
 */

const now = Date.parse("2026-12-13T12:00:00.000Z");
const later = (ms: number) => new Date(now + ms).toISOString();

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

const input: UserInput = { text: "hello", attachments: [], from: "user" };
const settle = () => new Promise((r) => setTimeout(r, 20));

/**
 * A PM session on opencode/a whose role lists other/x: a usage limit moves it to another
 * provider, so the switch replaces the session (`fallBack`). The retirement can be held to let
 * the switch timeout fire in the middle of it.
 */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "codeden-98-"));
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

  const waiting: QueuedMessage = {
    id: "q1",
    sessionId: pm.id,
    input: { text: "queued", attachments: [], from: "user" },
    from: "user",
    createdAt: later(-60_000),
  };
  const adopted: { id: string; messages: unknown[] }[] = [];
  const restored: QueuedMessage[] = [];
  let started = 0;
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
    stopKeepingQueue: async () => {
      enteredResolve();
      await gate;
      return [waiting];
    },
    restoreQueued: (messages: QueuedMessage[]) => void restored.push(...messages),
    // The restored session is opened again so its queue is delivered (issue #134).
    reopen: () => {},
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
  const released: string[] = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const switcher = new RoleLimitSwitch({
    store: { append: () => {} } as never,
    repo,
    roles,
    inbox: { put: () => {} } as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { providers } as never,
    sessions: sessions as never,
    continuations: {
      hold: () => {},
      takenOver: () => {},
      release: (id: string, turn: string) => void released.push(`${id}:${turn}`),
    },
    ready: async () => ["opencode", "other"],
    timezone: () => "UTC",
    now: () => now,
    setTimer: (fn) => {
      const id = timerId++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (handle: unknown) => timers.delete(handle as number),
  });
  return {
    db,
    repo,
    pm,
    waiting,
    switcher,
    adopted,
    restored,
    released,
    started: () => started,
    entered,
    release,
    timeout: () => [...timers.values()][0]?.(),
    fail: () => {
      switcher.sending(pm, input, "user");
      switcher.onEvents([
        {
          type: "agent.turn.failed",
          sessionId: pm.id,
          payload: {
            threadId: "t1",
            turnId: "u1",
            error: { kind: "usage_limit", message: "limit", retryAt: later(60_000) },
          },
        } as unknown as RawEventEnvelope,
      ]);
    },
  };
}

describe("a provider switch that replaces the role session", () => {
  it("sends the failed turn's message to the new session when it finishes in time", async () => {
    const e = setup();
    e.fail();
    await e.entered;
    e.release();
    await e.switcher.idle();
    expect(e.adopted).toEqual([{ id: "pm-2", messages: [{ input, from: "user" }, e.waiting] }]);
    expect(e.started()).toBe(1);
    expect(e.restored).toEqual([]);
    expect(e.released).toEqual([]);
    e.db.close();
  });

  it("does not continue the failed turn when its fallback finishes after the timeout", async () => {
    const e = setup();
    e.fail();
    // The switch is held while the role session is retired for the fallback.
    await e.entered;
    // Its timeout fires: the automatic retry gets the failed turn.
    e.timeout();
    await e.switcher.idle();
    expect(e.released).toEqual(["pm-1:u1"]);
    // The fallback answers late and finishes its work.
    e.release();
    await settle();
    // The abandoned switch must not send the failed turn's message to the new session too.
    expect(e.adopted).toEqual([]);
    expect(e.restored).toEqual([e.waiting]);
    expect(e.repo.find(e.pm.id)?.session.archivedAt).toBeNull();
    e.db.close();
  });
});
