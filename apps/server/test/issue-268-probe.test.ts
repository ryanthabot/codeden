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
 * Regression tests for issue #268: a role session waiting for every model's limit keeps its
 * wait in the start metadata. Archiving the session (a role switch retires it) left the wait
 * behind, so restoring it (an abandoned switch puts it back) and restarting the server armed a
 * retry for a reset that may be long past, delivering the role's old message at once.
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

describe("issue #268: a limit wait on an archived session", () => {
  let dir: string;
  let database: Database;
  let store: EventStore;
  let repo: SessionRepo;
  let pm: Session;
  let clock = now;
  let timers: Map<number, () => void>;
  let timerId = 0;
  let adopted: { id: string; messages: unknown[] }[];

  beforeEach(() => {
    clock = now;
    timerId = 0;
    timers = new Map();
    adopted = [];
    dir = mkdtempSync(join(tmpdir(), "codeden-268-"));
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
      inbox: { put: () => {} } as never,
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

  /** The wait is kept with the session; the server stops, and the role session is retired. */
  async function waitingThenArchived() {
    const before = switcher();
    await allLimited(before);
    expect(repo.find(pm.id)?.startMeta?.limitWait).toBeTruthy();
    before.dispose();
    // A role switch retires the session while no switcher runs (a restart boundary): the
    // archive event's in-memory clear cannot be relied on, the persisted wait must not stay.
    repo.update(pm.id, (s) => ({ ...s, archivedAt: later(0) }));
  }

  it("drops the wait when the session is archived", async () => {
    await waitingThenArchived();
    expect(repo.find(pm.id)?.startMeta?.limitWait ?? null).toBeNull();
  });

  it("does not re-arm it when the archived session is restored", async () => {
    await waitingThenArchived();
    // The move a -> b on the first failure already re-queued the message; only what the stale
    // wait would send after this point counts.
    const sent = adopted.length;
    // An abandoned role switch restores the session it retired.
    repo.update(pm.id, (s) => ({ ...s, archivedAt: null }));

    const after = switcher();
    after.rearm();
    clock = now + 60_001;
    for (const fire of [...timers.values()]) fire();
    await settle();
    await settle();

    expect(adopted.length).toBe(sent);
    expect(repo.find(pm.id)?.startMeta?.limitWait ?? null).toBeNull();
  });

  it("does not re-arm a wait persisted before the fix on an archived session (#289)", async () => {
    const before = switcher();
    await allLimited(before);
    const wait = repo.find(pm.id)?.startMeta?.limitWait;
    expect(wait).toBeTruthy();
    const sent = adopted.length;
    before.dispose();
    // A row written by a build before #282: the session was archived with its wait still kept.
    repo.update(pm.id, (s) => ({ ...s, archivedAt: later(0) }));
    repo.setStartMeta(pm.id, (meta) => ({ ...(meta ?? emptyMeta), limitWait: wait ?? null }));

    // The server starts again (the upgrade) while the session is still archived: the legacy
    // wait must be dropped then, not kept for a restore to bring back.
    const upgraded = switcher();
    upgraded.rearm();
    upgraded.dispose();

    // An abandoned role switch restores the session, and the next start must not arm the wait.
    repo.update(pm.id, (s) => ({ ...s, archivedAt: null }));
    const after = switcher();
    after.rearm();
    clock = now + 60_001;
    for (const fire of [...timers.values()]) fire();
    await settle();
    await settle();

    expect(adopted.length).toBe(sent);
    expect(repo.find(pm.id)?.startMeta?.limitWait ?? null).toBeNull();
  });
});
