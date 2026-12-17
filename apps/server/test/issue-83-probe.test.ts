import {
  type ProviderInfo,
  type RawEventEnvelope,
  type Session,
  Settings,
  type UserInput,
} from "@codeden/contracts";
import { describe, expect, it, vi } from "vitest";
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import type { StoredStartMeta } from "../src/services/sessions/repo";

/**
 * Regression test for issue #83: a Stop (or a new message) while a provider switch is still
 * deciding a failed turn wins over it. The switch awaits provider readiness and the session's
 * model update before it queues the turn's continuation again; nothing may be queued once the
 * user stopped the session or moved on.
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

const session = (over: Partial<Session> = {}): Session =>
  ({
    id: "s1",
    role: "pm",
    projectId: null,
    provider: "opencode",
    model: "a",
    status: "failed",
    rootThreadId: "t1",
    ...over,
  }) as Session;

/** An env whose switch can be held at one of its awaits, to stop the session meanwhile. */
function env(gateAt: "update" | "ready") {
  let current = session();
  let meta: StoredStartMeta | null = null;
  const updates: { id: string; req: unknown }[] = [];
  const queued: unknown[] = [];
  const appended: unknown[] = [];
  const continuations = { hold: vi.fn(), takenOver: vi.fn(), release: vi.fn() };
  let release = () => {};
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let enteredResolve = () => {};
  const entered = new Promise<void>((r) => {
    enteredResolve = r;
  });
  const switcher = new RoleLimitSwitch({
    store: { append: (events: unknown[]) => void appended.push(...events) } as never,
    repo: {
      find: (id: string) =>
        id === current.id ? { session: current, usage: null, startMeta: meta } : undefined,
      setStartMeta: (_id: string, change: (m: StoredStartMeta | null) => StoredStartMeta) => {
        meta = change(meta);
      },
    } as never,
    roles: { fallBack: vi.fn(async () => undefined) } as never,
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
      update: async (id: string, req: Partial<Session>) => {
        updates.push({ id, req });
        if (gateAt === "update") {
          enteredResolve();
          await gate;
        }
        current = { ...current, ...req } as Session;
        return current;
      },
      adoptQueued: (_id: string, messages: unknown) => void queued.push(messages),
    } as never,
    ready: async () => {
      if (gateAt === "ready") {
        enteredResolve();
        await gate;
      }
      return ["opencode"];
    },
    continuations,
    timezone: () => "UTC",
    now: () => now,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  return {
    switcher,
    updates,
    queued,
    appended,
    continuations,
    entered,
    release,
    /** What Stop does: the session ends and the server says so. */
    stop: () => {
      current = { ...current, status: "stopped" };
      switcher.onEvents([
        {
          type: "session.updated",
          sessionId: current.id,
          payload: { session: current },
        } as unknown as RawEventEnvelope,
      ]);
    },
  };
}

const failed = (): RawEventEnvelope =>
  ({
    type: "agent.turn.failed",
    sessionId: "s1",
    payload: {
      threadId: "t1",
      turnId: "u1",
      error: { kind: "usage_limit", message: "limit", retryAt: later(60_000) },
    },
  }) as unknown as RawEventEnvelope;

const input: UserInput = { text: "hello", attachments: [], from: "user" };

describe("a provider switch deciding a failed turn", () => {
  it("does not continue the turn when the session is stopped during the model update", async () => {
    const e = env("update");
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.entered;
    e.stop();
    e.release();
    await e.switcher.idle();
    expect(e.queued).toEqual([]);
    // No notice claims a switch that was cancelled.
    expect(e.appended).toEqual([]);
    // The automatic retry is told the switch gave the turn up, never that it took it over.
    expect(e.continuations.takenOver).not.toHaveBeenCalled();
    expect(e.continuations.release).toHaveBeenCalledWith("s1", "u1");
  });

  it("does not continue the turn when a new message arrives during the model update", async () => {
    const e = env("update");
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.entered;
    e.switcher.sending(
      session(),
      { text: "never mind, do this instead", attachments: [], from: "user" },
      "user",
    );
    e.release();
    await e.switcher.idle();
    expect(e.queued).toEqual([]);
    expect(e.continuations.takenOver).not.toHaveBeenCalled();
    expect(e.continuations.release).toHaveBeenCalledWith("s1", "u1");
  });

  it("does not switch a session stopped while provider readiness is checked", async () => {
    const e = env("ready");
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.entered;
    e.stop();
    e.release();
    await e.switcher.idle();
    expect(e.updates).toEqual([]);
    expect(e.queued).toEqual([]);
    expect(e.continuations.takenOver).not.toHaveBeenCalled();
    expect(e.continuations.release).toHaveBeenCalledWith("s1", "u1");
  });
});
