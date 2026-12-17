import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type InboxItem,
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
import {
  RoleLimitSwitch,
  UNAVAILABLE_SKIP_MS,
} from "../src/services/orchestration/role-limit-switch";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Issue #152: a role moved because its provider's endpoint was unavailable comes back once the
 * skip passes. Its move-back notice must say that, not that a usage limit has reset.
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

/** A PM on opencode/a whose role lists other/x, so both limits and outages move it away. */
function setup() {
  let clock = now;
  const dir = mkdtempSync(join(tmpdir(), "codeden-152-"));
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
  const inbox: InboxItem[] = [];
  let started = 0;
  const sessions = {
    isDelivering: () => false,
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
        createdAt: `2026-12-13T12:${String(10 + started).padStart(2, "0")}:00.000Z`,
      };
      repo.create(created, emptyMeta);
      return { status: "started" };
    },
  };
  const providers = () => [provider("opencode", ["a"]), provider("other", ["x"])];
  let switcher: RoleLimitSwitch;
  const roles = new RoleSessions({
    db: db.db,
    repo,
    sessions: sessions as never,
    inbox: { list: () => [], close: () => {} } as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { isConnected: () => true, providers } as never,
    onMoved: (from, to, why, cause) => switcher.moved(from, to, why, cause),
    now: () => clock,
  });
  const timers = new Map<number, () => void>();
  let timerId = 0;
  switcher = new RoleLimitSwitch({
    store: {
      append: (...args: Parameters<EventStore["append"]>) => store.append(...args),
    },
    repo,
    roles,
    inbox: { put: (item: InboxItem) => void inbox.push(item) } as never,
    projects: { get: () => project } as never,
    settings: { get: () => settings } as never,
    runner: { providers } as never,
    sessions: sessions as never,
    ready: async () => ["opencode", "other"],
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
    adopted,
    inbox,
    advance: (ms: number) => {
      clock = now + ms;
    },
    unavailable: () => {
      switcher.sending(pm, input, "user");
      switcher.onEvents([
        {
          type: "agent.turn.failed",
          sessionId: pm.id,
          payload: {
            threadId: "t1",
            turnId: "u1",
            error: {
              kind: "provider_unavailable",
              code: "provider_unavailable",
              message: "Upstream request failed: Endpoint is unavailable.",
            },
          },
        } as unknown as RawEventEnvelope,
      ]);
    },
  };
}

describe("the notice after an unavailable endpoint's skip", () => {
  it("says the endpoint is back, not that a usage limit has reset", async () => {
    const e = setup();
    e.unavailable();
    await e.switcher.idle();

    // The skip passes: the role goes back home, and the notice follows why it moved.
    e.advance(UNAVAILABLE_SKIP_MS + 60_000 + 1);
    await e.roles.ensure("pm", "p1");
    const back = e.inbox.filter((item) => (item.body ?? "").includes("Switched back"));
    expect(back).toHaveLength(1);
    expect(back[0]?.body ?? "").toContain("endpoint is available again");
    expect(back[0]?.body ?? "").not.toContain("usage limit");

    // The fallback remembered that the endpoint was unavailable, not a usage limit.
    expect(e.repo.find("pm-2")?.startMeta?.fallback).toMatchObject({
      home: "opencode",
      homeModel: "a",
      until: later(UNAVAILABLE_SKIP_MS),
      cause: "provider_unavailable",
    });
    e.db.close();
  });
});
