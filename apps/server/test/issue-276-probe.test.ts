import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
import {
  FAILED_START_RETRY_MS,
  LIMIT_RESET_MARGIN_MS,
} from "../src/services/orchestration/role-fallback";
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import { RoleSessions } from "../src/services/orchestration/role-sessions";
import { SessionRepo, type StoredStartMeta } from "../src/services/sessions/repo";
import { sampleSession } from "./helpers";

/**
 * Regression tests for issue #276: a role moved off a provider that failed to start it tries
 * that provider again after a while (a probe), instead of staying on the fallback until its
 * provider setting is changed; a still-broken home moves it off again without losing the
 * message that waited.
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

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "codeden-276-"));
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
  let clock = now;
  // Providers that cannot open a session right now (signed out, CLI too old, ...).
  const broken = new Set<string>();
  // Providers whose start is refused outright (the session cannot even be made).
  const refuse = new Set<string>();
  const attempts = { count: 0 };
  const ready = new Set(["opencode", "other"]);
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
  const queues = new Map<string, QueuedMessage[]>([[pm.id, [waiting]]]);
  const adopted: { id: string; messages: QueuedMessage[] }[] = [];
  const items: InboxItem[] = [];
  let started = 0;
  const sessions = {
    isDelivering: () => false,
    stop: async () => {},
    stopKeepingQueue: async (id: string) => {
      const queued = queues.get(id) ?? [];
      queues.delete(id);
      return queued;
    },
    restoreQueued: (messages: QueuedMessage[]) => {
      for (const message of messages)
        queues.set(message.sessionId, [...(queues.get(message.sessionId) ?? []), message]);
    },
    adoptQueued: (id: string, messages: QueuedMessage[]) => {
      adopted.push({ id, messages });
      queues.set(id, [...(queues.get(id) ?? []), ...messages]);
    },
    update: async (id: string, req: Partial<Session>) => repo.update(id, (s) => ({ ...s, ...req })),
    start: async (request: { provider?: string; model?: string }) => {
      attempts.count += 1;
      const on = request.provider ?? "opencode";
      if (refuse.has(on)) throw new Error(`${on} refused the start`);
      started += 1;
      const created: Session = {
        ...sampleSession,
        id: `pm-${started + 1}`,
        role: "pm",
        projectId: "p1",
        provider: on,
        model: request.model ?? null,
        // A provider that can't open the session fails it before its first turn.
        status: broken.has(on) ? "failed" : "idle",
        cwd: dir,
        createdAt: new Date(clock).toISOString(),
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
    now: () => clock,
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
    ready: async () => [...ready],
    timezone: () => "UTC",
    now: () => clock,
  });
  return {
    db,
    repo,
    roles,
    pm,
    waiting,
    adopted,
    items,
    broken,
    refuse,
    attempts: () => attempts.count,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("a PM moved off a provider that failed to start (issue #276)", () => {
  it("comes back to its own provider once the failed start's probe passes", async () => {
    const e = setup();
    const moved = await e.roles.ensure("pm", "p1");
    expect(moved.provider).toBe("other");
    // The message that waited on the failed session went to the new one.
    expect(e.adopted).toEqual([{ id: moved.id, messages: [e.waiting] }]);
    e.advance(FAILED_START_RETRY_MS + LIMIT_RESET_MARGIN_MS);
    const home = await e.roles.ensure("pm", "p1");
    expect(home.provider).toBe("opencode");
    expect(home.model).toBe("a");
    expect(home.id).not.toBe(moved.id);
    e.db.close();
  });

  it("moves off a still-broken home again, keeps the message and waits before the next probe", async () => {
    const e = setup();
    const moved = await e.roles.ensure("pm", "p1");
    expect(moved.provider).toBe("other");
    e.broken.add("opencode");
    e.advance(FAILED_START_RETRY_MS + LIMIT_RESET_MARGIN_MS);
    const tried = await e.roles.ensure("pm", "p1");
    expect(tried.provider).toBe("opencode");
    expect(tried.status).toBe("failed");
    const away = await e.roles.ensure("pm", "p1");
    expect(away.provider).toBe("other");
    expect(away.status).toBe("idle");
    // The waiting message moved along, not lost.
    expect(e.adopted.at(-1)).toEqual({ id: away.id, messages: [e.waiting] });
    // No tight loop: the next use stays put until the new probe passes.
    const stays = await e.roles.ensure("pm", "p1");
    expect(stays.id).toBe(away.id);
    e.db.close();
  });

  it("backs off when the provider refuses the start again, instead of retrying on every use", async () => {
    const e = setup();
    const moved = await e.roles.ensure("pm", "p1");
    expect(moved.provider).toBe("other");
    e.refuse.add("opencode");
    e.advance(FAILED_START_RETRY_MS + LIMIT_RESET_MARGIN_MS);
    await expect(e.roles.ensure("pm", "p1")).rejects.toThrow("opencode refused the start");
    const attempts = e.attempts();
    // The probe moved out: the next use keeps the fallback instead of trying home again.
    const stays = await e.roles.ensure("pm", "p1");
    expect(stays.provider).toBe("other");
    expect(e.attempts()).toBe(attempts);
    // The waiting message is still there for the next try.
    expect(e.adopted.at(-1)).toEqual({ id: moved.id, messages: [e.waiting] });
    e.db.close();
  });
});
