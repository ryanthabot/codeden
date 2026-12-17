import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Project,
  type ProviderInfo,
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
 * Regression test for issue #203: the limit-reset retry must act on the fallback state of its
 * own wait, keep home's reset time when it moves the role, and let retirement bring the role
 * home once that reset passes.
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

/**
 * Polls until `check` holds. The retry runs through a promise chain, which a loaded shard can
 * stretch for seconds, so the deadline is generous (below the suite's 40 s test timeout, so a
 * stuck wait reports itself) instead of a tight timer.
 */
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out after 30000 ms waiting for the retry");
    await new Promise((r) => setTimeout(r, 50));
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "codeden-203-"));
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
        models: [{ provider: "opencode", model: "b" }],
      },
    },
  });
  let clock = now;
  let ready = ["opencode"];
  const providers = () => [provider("opencode", ["a", "b"]), provider("other", ["x"])];
  // The role runs on its fallback model b; home a is limited until T+120.
  const pm: Session = {
    ...sampleSession,
    id: "pm-1",
    role: "pm",
    projectId: "p1",
    provider: "opencode",
    model: "b",
    status: "idle",
    rootThreadId: "t1",
    cwd: dir,
    createdAt: "2026-12-13T11:00:00.000Z",
  };
  repo.create(pm, {
    ...emptyMeta,
    fallback: {
      home: "opencode",
      homeModel: "a",
      until: later(120_000),
      limited: { "opencode::a": later(120_000) },
    },
  });

  const adopted: { id: string; messages: unknown[] }[] = [];
  let started = 0;
  const sessions = {
    isDelivering: () => false,
    stopKeepingQueue: async () => [],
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
        createdAt: "2026-12-13T12:30:00.000Z",
      };
      repo.create(created, emptyMeta);
      return { status: "started" };
    },
  };
  const roles = new RoleSessions({
    db: db.db,
    repo,
    sessions: sessions as never,
    inbox: { list: () => [], close: () => {} } as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { isConnected: () => true, providers } as never,
    now: () => clock,
  });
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
    ready: async () => ready,
    timezone: () => "UTC",
    now: () => clock,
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
    roles,
    switcher,
    pm,
    adopted,
    timers,
    setClock: (at: number) => {
      clock = at;
    },
    setReady: (ids: string[]) => {
      ready = ids;
    },
  };
}

describe("the reset retry keeps the fallback state (issue #203)", () => {
  it("moves the role home once home's reset passes after the retry", async () => {
    const e = setup();
    e.switcher.sending(e.pm, input, "user");
    e.switcher.onEvents([
      {
        type: "agent.turn.failed",
        sessionId: e.pm.id,
        payload: {
          threadId: "t1",
          turnId: "u1",
          error: { kind: "usage_limit", message: "limit", retryAt: later(60_000) },
        },
      } as unknown as RawEventEnvelope,
    ]);
    await e.switcher.idle();
    // Every target is limited (the other provider is not ready): the message waits.
    expect(e.timers.size).toBe(1);

    // At b's reset the other provider is ready, home a is still limited.
    e.setReady(["opencode", "other"]);
    e.setClock(now + 60_001);
    [...e.timers.values()][0]?.();
    await until(() => e.repo.find("pm-2") !== undefined);
    // The role moved to x, and the new session kept b's limit and home's reset.
    expect(e.repo.find("pm-2")?.startMeta?.fallback).toEqual({
      home: "opencode",
      homeModel: "a",
      until: later(120_000),
      limited: { "opencode::a": later(120_000), "opencode::b": later(60_000) },
      cause: "usage_limit",
    });

    // Once home's reset has passed, the role's next use retires the fallback and goes home.
    e.setClock(now + 120_000 + 60_001);
    const home = await e.roles.ensure("pm", "p1");
    expect(home.provider).toBe("opencode");
    expect(home.model).toBe("a");
    expect(e.repo.find(home.id)?.startMeta?.fallback ?? null).toBeNull();
    e.db.close();
  });
});
