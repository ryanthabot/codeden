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

const now = Date.parse("2026-12-13T12:00:00.000Z");
const later = (ms: number) => new Date(now + ms).toISOString();

const provider = (id: string, models: { id: string; efforts?: string[] }[]): ProviderInfo =>
  ({
    id,
    displayName: id,
    capabilities: { readOnly: true, reasoningEffort: true },
    models: models.map((m) => ({ id: m.id, label: m.id, efforts: m.efforts ?? [] })),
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

function env(opts: {
  providers?: ProviderInfo[];
  settings?: string[];
  clock?: () => number;
  ready?: () => Promise<string[]>;
  continuations?: {
    hold: (sessionId: string, turnId: string) => void;
    takenOver: (sessionId: string, turnId: string) => void;
    release: (sessionId: string, turnId: string) => void;
  };
}) {
  let current = session();
  let meta: StoredStartMeta | null = null;
  const appended: unknown[] = [];
  const inbox: unknown[] = [];
  const updates: { id: string; req: unknown }[] = [];
  const queued: unknown[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const cleared: unknown[] = [];
  let timerId = 0;
  const fallBack = vi.fn(async () => undefined);
  const switcher = new RoleLimitSwitch({
    store: { append: (events: unknown[]) => void appended.push(...events) } as never,
    repo: {
      find: (id: string) =>
        id === current.id ? { session: current, usage: null, startMeta: meta } : undefined,
      setStartMeta: (_id: string, change: (m: StoredStartMeta | null) => StoredStartMeta) => {
        meta = change(meta);
      },
    } as never,
    roles: { fallBack } as never,
    inbox: { put: (item: unknown) => void inbox.push(item) } as never,
    projects: { get: () => undefined } as never,
    settings: {
      get: () =>
        Settings.parse({
          providers: {
            pm: {
              provider: "opencode",
              model: "a",
              models: (opts.settings ?? ["b"]).map((model) => ({ provider: "opencode", model })),
            },
          },
        }),
    } as never,
    runner: {
      providers: () => opts.providers ?? [provider("opencode", [{ id: "a" }, { id: "b" }])],
    },
    sessions: {
      update: async (id: string, req: Partial<Session>) => {
        updates.push({ id, req });
        current = { ...current, ...req } as Session;
        return current;
      },
      adoptQueued: (id: string, messages: unknown) => void queued.push({ id, messages }),
    } as never,
    ...(opts.continuations && { continuations: opts.continuations }),
    ready: opts.ready ?? (async () => ["opencode"]),
    timezone: () => "UTC",
    now: opts.clock ?? (() => now),
    setTimer: (fn, ms) => {
      const id = timerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (handle: unknown) => {
      cleared.push(handle);
      timers.delete(handle as number);
    },
  });
  return {
    switcher,
    appended,
    inbox,
    updates,
    queued,
    timers,
    cleared,
    fallBack,
    meta: () => meta,
  };
}

function failed(retryAt: string | null = later(60_000)): RawEventEnvelope {
  return {
    type: "agent.turn.failed",
    sessionId: "s1",
    payload: {
      threadId: "t1",
      turnId: "u1",
      error: { kind: "usage_limit", message: "limit", retryAt },
    },
  } as unknown as RawEventEnvelope;
}

const input: UserInput = { text: "hello", attachments: [], from: "user" };
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("RoleLimitSwitch", () => {
  it("moves to the next model on the same provider in place and sends the message again", async () => {
    const e = env({});
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.switcher.idle();
    expect(e.fallBack).not.toHaveBeenCalled();
    expect(e.updates).toEqual([{ id: "s1", req: { model: "b", effort: null } }]);
    expect(e.queued).toEqual([{ id: "s1", messages: [{ input, from: "user" }] }]);
    expect(e.meta()?.fallback?.limited["opencode::a"]).toBe(later(60_000));
    expect(e.appended.length).toBe(1);
    expect(e.inbox.length).toBe(0);
  });

  it("does nothing for a sign-in error", async () => {
    const e = env({});
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([
      {
        type: "agent.turn.failed",
        sessionId: "s1",
        payload: { threadId: "t1", turnId: "u1", error: { kind: "auth", message: "sign in" } },
      } as unknown as RawEventEnvelope,
    ]);
    await e.switcher.idle();
    expect(e.updates).toEqual([]);
    expect(e.queued).toEqual([]);
  });

  it("queues the message when every model is limited, and tries again at the reset", async () => {
    let clock = now;
    const e = env({ clock: () => clock });
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed(later(60_000))]);
    await e.switcher.idle();
    // a is limited: the switch went to b.
    expect(e.updates.length).toBe(1);
    // b fails as well: every model is limited, so it waits.
    e.switcher.onEvents([failed(later(120_000))]);
    await e.switcher.idle();
    expect(e.timers.size).toBe(1);
    expect([...e.timers.values()][0]?.ms).toBe(60_000);
    // At a's reset, a is tried again and the message sent there.
    clock = now + 60_001;
    const before = e.queued.length;
    [...e.timers.values()][0]?.fn();
    await settle();
    expect(e.updates.at(-1)).toEqual({ id: "s1", req: { model: "a", effort: null } });
    expect(e.queued.length).toBe(before + 1);
  });

  it("stops waiting for a reset when the session is stopped", async () => {
    const e = env({});
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed(later(60_000))]);
    await e.switcher.idle();
    // b fails as well: every model is limited, so the message waits for the earliest reset.
    e.switcher.onEvents([failed(later(120_000))]);
    await e.switcher.idle();
    expect(e.timers.size).toBe(1);
    e.switcher.onEvents([
      {
        type: "session.updated",
        sessionId: "s1",
        payload: { session: session({ status: "stopped" }) },
      } as unknown as RawEventEnvelope,
    ]);
    expect(e.timers.size).toBe(0);
  });

  it("lets the automatic retry go on when the readiness check hangs", async () => {
    const released: string[] = [];
    const takenOver: string[] = [];
    let checks = 0;
    const e = env({
      // The first readiness check hangs; a later switch gets an answer.
      ready: () =>
        ++checks === 1 ? new Promise<string[]>(() => {}) : Promise.resolve(["opencode"]),
      continuations: {
        hold: () => {},
        takenOver: (id, turn) => void takenOver.push(`${id}:${turn}`),
        release: (id, turn) => void released.push(`${id}:${turn}`),
      },
    });
    e.switcher.onEvents([failed()]);
    await settle();
    // The switch is held on the readiness check: its timeout is the only timer.
    expect(e.timers.size).toBe(1);
    [...e.timers.values()][0]?.fn();
    await e.switcher.idle();
    expect(takenOver).toEqual([]);
    expect(released).toEqual(["s1:u1"]);
    // The next failure is not queued behind the hung switch.
    e.switcher.onEvents([failed()]);
    await e.switcher.idle();
    expect(e.updates.length).toBe(1);
  });

  it("does not continue the turn when the switch finishes after its timeout", async () => {
    let answer: (ids: string[]) => void = () => {};
    const release = vi.fn();
    const e = env({
      ready: () => new Promise<string[]>((resolve) => (answer = resolve)),
      continuations: { hold: () => {}, takenOver: () => {}, release },
    });
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await settle();
    expect(e.timers.size).toBe(1);
    [...e.timers.values()][0]?.fn();
    await e.switcher.idle();
    // The readiness check answers late: the abandoned switch must not move the session.
    answer(["opencode"]);
    await settle();
    expect(e.updates).toEqual([]);
    expect(e.queued).toEqual([]);
    expect(release).toHaveBeenCalledTimes(1);
  });
});
