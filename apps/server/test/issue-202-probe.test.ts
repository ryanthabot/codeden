import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProviderInfo,
  type RawEventEnvelope,
  type Session,
  Settings,
  type UserInput,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression tests for issue #202: when every model is limited, the failed turn's message
 * waits in memory for the earliest reset. A restart dropped it silently, though the owner was
 * told it was queued, and a retry that found the session stopped or archived said nothing.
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
const settle = () => new Promise((r) => setTimeout(r, 0));

function failed(retryAt: string | null): RawEventEnvelope {
  return {
    type: "agent.turn.failed",
    sessionId: "pm-1",
    payload: {
      threadId: "t1",
      turnId: "u1",
      error: { kind: "usage_limit", message: "limit", retryAt },
    },
  } as unknown as RawEventEnvelope;
}

describe("issue #202: a limit wait across a restart", () => {
  let dir: string;
  let database: Database;
  let store: EventStore;
  let repo: SessionRepo;
  let pm: Session;
  let clock = now;
  let timers: Map<number, () => void>;
  let timerId = 0;
  let adopted: { id: string; messages: unknown[] }[];
  let inbox: unknown[];

  beforeEach(() => {
    clock = now;
    timerId = 0;
    timers = new Map();
    adopted = [];
    inbox = [];
    dir = mkdtempSync(join(tmpdir(), "codeden-202-"));
    database = openDatabase(join(dir, "codeden.db"));
    store = new EventStore(database.db);
    repo = new SessionRepo(database.db, store);
    pm = {
      ...sampleSession,
      id: "pm-1",
      role: "pm",
      projectId: null,
      provider: "opencode",
      model: "a",
      status: "failed",
      rootThreadId: "t1",
      createdAt: "2026-12-13T11:00:00.000Z",
    };
    repo.create(pm, emptyMeta);
  });

  afterEach(() => {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A switcher over the same persisted state, as the server builds one at start. */
  function switcher() {
    return new RoleLimitSwitch({
      store: { append: () => {} } as never,
      repo,
      roles: { fallBack: async () => undefined } as never,
      inbox: { put: (item: unknown) => void inbox.push(item) } as never,
      projects: { get: () => undefined } as never,
      settings: {
        get: () =>
          Settings.parse({
            providers: {
              pm: {
                provider: "opencode",
                model: "a",
                models: [{ provider: "opencode", model: "b" }],
              },
            },
          }),
      } as never,
      runner: { providers: () => [provider("opencode", ["a", "b"])] },
      sessions: {
        update: async (id: string, req: Partial<Session>) =>
          repo.update(id, (s) => ({ ...s, ...req })),
        adoptQueued: (id: string, messages: unknown[]) => void adopted.push({ id, messages }),
      } as never,
      ready: async () => ["opencode"],
      timezone: () => "UTC",
      now: () => clock,
      setTimer: (fn: () => void) => {
        const id = timerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimer: (handle: unknown) => void timers.delete(handle as number),
    });
  }

  /** Send a message and fail it twice: the first failure moves a -> b, the second limits both. */
  async function allLimited(e: RoleLimitSwitch) {
    e.sending(pm, input, "user");
    e.onEvents([failed(later(60_000))]);
    await e.idle();
    expect(repo.find(pm.id)?.session.model).toBe("b");
    e.onEvents([failed(later(120_000))]);
    await e.idle();
    expect(timers.size).toBe(1);
  }

  it("tries the waiting message again after a restart", async () => {
    const before = switcher();
    await allLimited(before);
    // The wait is part of the session, not only of this process's memory.
    expect(repo.find(pm.id)?.startMeta).toMatchObject({
      limitWait: { first: { input, from: "user" }, at: later(60_000) },
    });

    before.dispose();
    expect(timers.size).toBe(0);

    const after = switcher();
    after.rearm();
    clock = now + 60_001;
    for (const fire of [...timers.values()]) fire();
    await settle();
    await settle();

    expect(adopted.at(-1)).toEqual({ id: "pm-1", messages: [{ input, from: "user" }] });
    expect(repo.find(pm.id)?.startMeta?.limitWait ?? null).toBeNull();
  });

  it("says so when the wait is dropped because the session was stopped", async () => {
    const e = switcher();
    await allLimited(e);
    // Stopped while the server was away (or before the event reached the switcher).
    repo.update(pm.id, (s) => ({ ...s, status: "stopped" }));
    const sent = adopted.length;
    clock = now + 60_001;
    for (const fire of [...timers.values()]) fire();
    await settle();
    await settle();

    // Nothing is sent to a stopped session, and the dropped message is not silent.
    expect(adopted.length).toBe(sent);
    expect(inbox.length).toBe(1);
  });
});
