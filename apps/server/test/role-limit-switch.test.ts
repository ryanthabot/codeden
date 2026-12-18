import {
  type ProviderInfo,
  type RawEventEnvelope,
  type Session,
  Settings,
  type UserInput,
} from "@codeden/contracts";
import { describe, expect, it, vi } from "vitest";
import { MAX_TIMER_MS, RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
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
  settings?: (string | { provider: string; model: string })[];
  clock?: () => number;
  ready?: () => Promise<string[]>;
  /** Detection's line for a provider that can't run ("Codex is not signed in"). */
  providerMessage?: (provider: string) => string | null;
  /** Whether a session update fails now (the runner is away or draining). */
  failUpdate?: () => boolean;
  /** Whether a message is on its way to the runner now (default: no). */
  delivering?: () => boolean;
  continuations?: {
    hold: (sessionId: string, turnId: string) => void;
    takenOver: (sessionId: string, turnId: string) => void;
    release: (sessionId: string, turnId: string) => void;
  };
  /** The session the role runs now (default: a PM on opencode/a). */
  session?: Partial<Session>;
  /** Its stored start metadata (default: none). */
  meta?: StoredStartMeta | null;
}) {
  let current = session(opts.session);
  let meta: StoredStartMeta | null = opts.meta ?? null;
  const appended: unknown[] = [];
  const inbox: unknown[] = [];
  const updates: { id: string; req: unknown }[] = [];
  const queued: unknown[] = [];
  const logs: string[] = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const cleared: unknown[] = [];
  const unrefed: number[] = [];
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
              models: (opts.settings ?? ["b"]).map((model) =>
                typeof model === "string" ? { provider: "opencode", model } : model,
              ),
            },
          },
        }),
    } as never,
    runner: {
      providers: () => opts.providers ?? [provider("opencode", [{ id: "a" }, { id: "b" }])],
    },
    sessions: {
      update: async (id: string, req: Partial<Session>) => {
        if (opts.failUpdate?.()) throw new Error("the runner is draining");
        updates.push({ id, req });
        current = { ...current, ...req } as Session;
        return current;
      },
      adoptQueued: (id: string, messages: unknown) => void queued.push({ id, messages }),
      isDelivering: () => opts.delivering?.() ?? false,
    } as never,
    ...(opts.continuations && { continuations: opts.continuations }),
    ...(opts.providerMessage && { providerMessage: opts.providerMessage }),
    ready: opts.ready ?? (async () => ["opencode"]),
    timezone: () => "UTC",
    log: (message: string) => void logs.push(message),
    now: opts.clock ?? (() => now),
    setTimer: (fn, ms) => {
      const id = timerId++;
      timers.set(id, { fn, ms });
      // As Node's timeout does, the handle can be unref'd: the fake records it.
      return { id, unref: () => void unrefed.push(id) };
    },
    clearTimer: (handle: unknown) => {
      cleared.push(handle);
      timers.delete((handle as { id: number }).id);
    },
  });
  return {
    switcher,
    appended,
    inbox,
    updates,
    queued,
    logs,
    timers,
    cleared,
    unrefed,
    fallBack,
    meta: () => meta,
  };
}

function failed(retryAt: string | null = later(60_000), turnId = "u1"): RawEventEnvelope {
  return {
    type: "agent.turn.failed",
    sessionId: "s1",
    payload: {
      threadId: "t1",
      turnId,
      error: { kind: "usage_limit", message: "limit", retryAt },
    },
  } as unknown as RawEventEnvelope;
}

function failedUnavailable(): RawEventEnvelope {
  return {
    type: "agent.turn.failed",
    sessionId: "s1",
    payload: {
      threadId: "t1",
      turnId: "u2",
      error: {
        kind: "provider_unavailable",
        code: "provider_unavailable",
        message: "Upstream request failed: Endpoint is unavailable.",
      },
    },
  } as unknown as RawEventEnvelope;
}

const input: UserInput = { text: "hello", attachments: [], from: "user" };
const settle = () => new Promise((r) => setTimeout(r, 0));

const emptyMeta: StoredStartMeta = {
  workspaceMode: "repo_root",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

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

  it("gives each of two overlapping limit failures its own hit and message", async () => {
    const takenOver: string[] = [];
    const released: string[] = [];
    const second: UserInput = { text: "second", attachments: [], from: "codeden" };
    let answer: (ids: string[]) => void = () => {};
    let checks = 0;
    const e = env({
      settings: ["b", "c"],
      providers: [provider("opencode", [{ id: "a" }, { id: "b" }, { id: "c" }])],
      // The first switch is held on the readiness check while the second failure arrives.
      ready: () =>
        ++checks === 1
          ? new Promise<string[]>((resolve) => (answer = resolve))
          : Promise.resolve(["opencode"]),
      continuations: {
        hold: () => {},
        takenOver: (id, turn) => void takenOver.push(`${id}:${turn}`),
        release: (id, turn) => void released.push(`${id}:${turn}`),
      },
    });
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed(later(60_000), "u1")]);
    await settle();
    // While the first switch decides, a second message goes out (CodeDen's own, so it doesn't
    // cancel the switch) and its turn fails too.
    e.switcher.sending(session(), second, "codeden");
    e.switcher.onEvents([failed(later(120_000), "u2")]);
    answer(["opencode"]);
    await e.switcher.idle();
    // Each failure sent its own turn's message again (the first switch must not resend the
    // second turn's message) and continued its own turn.
    expect(e.queued).toEqual([
      { id: "s1", messages: [{ input, from: "user" }] },
      { id: "s1", messages: [{ input: second, from: "codeden" }] },
    ]);
    expect(takenOver).toEqual(["s1:u1", "s1:u2"]);
    expect(released).toEqual([]);
    // Each failure moved the model on, one switch per failure.
    expect(e.updates).toEqual([
      { id: "s1", req: { model: "b", effort: null } },
      { id: "s1", req: { model: "c", effort: null } },
    ]);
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

  it("moves to the next model when the endpoint is unavailable, and says which model failed", async () => {
    const e = env({});
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failedUnavailable()]);
    await e.switcher.idle();
    expect(e.updates).toEqual([{ id: "s1", req: { model: "b", effort: null } }]);
    expect(e.queued).toEqual([{ id: "s1", messages: [{ input, from: "user" }] }]);
    const notice = (
      e.appended[0] as { payload: { item: { data: Record<string, unknown>; message: string } } }
    ).payload.item;
    expect(notice.data).toMatchObject({
      reason: "provider_unavailable",
      from: "opencode",
      fromModel: "a",
      to: "opencode",
      toModel: "b",
    });
    expect(notice.message).toContain("endpoint is unavailable");
    expect(notice.message).not.toContain("usage limit");
  });

  it("reports an unavailable endpoint with no other model instead of retrying it", async () => {
    const e = env({ providers: [provider("opencode", [{ id: "a" }])], settings: ["a"] });
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failedUnavailable()]);
    await e.switcher.idle();
    expect(e.updates).toEqual([]);
    // No reset time to wait for: nothing is retried in a loop.
    expect(e.timers.size).toBe(0);
    const notice = (
      e.appended[0] as { payload: { item: { data: Record<string, unknown>; message: string } } }
    ).payload.item;
    expect(notice.data).toMatchObject({ reason: "no_fallback", cause: "provider_unavailable" });
    expect(notice.message).toContain("no other model or provider");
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

  it("keeps home's reset and the latest limits when the reset retry moves the role", async () => {
    let clock = now;
    let ready = ["opencode"];
    const e = env({
      clock: () => clock,
      ready: async () => ready,
      providers: [
        provider("opencode", [{ id: "a" }, { id: "b" }]),
        provider("other", [{ id: "x" }]),
      ],
      settings: ["b"],
      // The role runs on its fallback model b; home a is limited until T+120.
      session: { model: "b" },
      meta: {
        ...emptyMeta,
        fallback: {
          home: "opencode",
          homeModel: "a",
          until: later(120_000),
          limited: { "opencode::a": later(120_000) },
        },
      },
    });
    e.switcher.sending(session({ model: "b" }), input, "user");
    // b hits its limit while the other provider isn't ready: there is nowhere to go yet.
    e.switcher.onEvents([failed(later(60_000))]);
    await e.switcher.idle();
    expect(e.timers.size).toBe(1);
    // At b's reset the other provider is ready but home a is still limited: the retry
    // moves the role to x and must carry b's limit and home's reset with it.
    ready = ["opencode", "other"];
    clock = now + 60_001;
    [...e.timers.values()][0]?.fn();
    await settle();
    const plan = (
      e.fallBack.mock.calls[0] as unknown as [
        Session,
        { fallback: NonNullable<StoredStartMeta["fallback"]> },
      ]
    )[1];
    expect(plan.fallback.until).toBe(later(120_000));
    expect(plan.fallback.limited["opencode::b"]).toBe(later(60_000));
  });

  it("saves the limits it retried from when the reset retry changes the model in place", async () => {
    let clock = now;
    const e = env({
      clock: () => clock,
      providers: [provider("opencode", [{ id: "a" }, { id: "b" }, { id: "c" }])],
      settings: ["b", "c"],
      session: { model: "b" },
      meta: {
        ...emptyMeta,
        fallback: {
          home: "opencode",
          homeModel: "a",
          until: later(120_000),
          limited: { "opencode::a": later(120_000), "opencode::c": later(50_000) },
        },
      },
    });
    e.switcher.sending(session({ model: "b" }), input, "user");
    // b hits its limit: every other model is limited as well, so it waits for c's reset.
    e.switcher.onEvents([failed(later(60_000))]);
    await e.switcher.idle();
    expect(e.timers.size).toBe(1);
    expect([...e.timers.values()][0]?.ms).toBe(50_000);
    // c's reset comes first: the retry changes the model to c on the same provider.
    clock = now + 50_001;
    [...e.timers.values()][0]?.fn();
    await settle();
    expect(e.updates.at(-1)).toEqual({ id: "s1", req: { model: "c", effort: null } });
    // b's limit and home's reset stay on record, so nothing moves back onto b while it lasts.
    expect(e.meta()?.fallback?.limited["opencode::b"]).toBe(later(60_000));
    expect(e.meta()?.fallback?.until).toBe(later(120_000));
  });

  it("clears home's reset when the retry lands back on home's target", async () => {
    let clock = now;
    const e = env({
      clock: () => clock,
      providers: [provider("opencode", [{ id: "a" }, { id: "b" }])],
      settings: ["b"],
      session: { model: "b" },
      meta: {
        ...emptyMeta,
        fallback: {
          home: "opencode",
          homeModel: "a",
          until: later(50_000),
          limited: { "opencode::a": later(50_000) },
        },
      },
    });
    e.switcher.sending(session({ model: "b" }), input, "user");
    e.switcher.onEvents([failed(later(60_000))]);
    await e.switcher.idle();
    expect(e.timers.size).toBe(1);
    // a's reset comes first: the retry goes back to a, home's own target.
    clock = now + 50_001;
    [...e.timers.values()][0]?.fn();
    await settle();
    expect(e.updates.at(-1)).toEqual({ id: "s1", req: { model: "a", effort: null } });
    // There is nothing left to go home for, but b's limit is still remembered.
    expect(e.meta()?.fallback?.until).toBeNull();
    expect(e.meta()?.fallback?.limited["opencode::b"]).toBe(later(60_000));
  });

  it("catches a failed retry at the limit reset instead of leaving it unhandled", async () => {
    let clock = now;
    let fail = false;
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => void rejections.push(error);
    process.on("unhandledRejection", onRejection);
    try {
      const e = env({ clock: () => clock, failUpdate: () => fail });
      e.switcher.sending(session(), input, "user");
      e.switcher.onEvents([failed(later(60_000))]);
      await e.switcher.idle();
      // b fails as well: every model is limited, so the message waits for a's reset.
      e.switcher.onEvents([failed(later(120_000))]);
      await e.switcher.idle();
      expect(e.timers.size).toBe(1);
      // The runner is draining when the reset comes: moving the session back to a fails.
      fail = true;
      clock = now + 60_001;
      [...e.timers.values()][0]?.fn();
      await settle();
      await settle();
      expect(rejections).toEqual([]);
      expect(e.logs.some((line) => line.includes("the runner is draining"))).toBe(true);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("catches a failed retry of the re-armed wait too", async () => {
    let clock = now;
    let fail = false;
    let ready = ["opencode"];
    const rejections: unknown[] = [];
    const onRejection = (error: unknown) => void rejections.push(error);
    process.on("unhandledRejection", onRejection);
    try {
      const e = env({ clock: () => clock, ready: async () => ready, failUpdate: () => fail });
      e.switcher.sending(session(), input, "user");
      e.switcher.onEvents([failed(later(60_000))]);
      await e.switcher.idle();
      // b fails as well: every model is limited, so the message waits for a's reset.
      e.switcher.onEvents([failed(later(120_000))]);
      await e.switcher.idle();
      expect(e.timers.size).toBe(1);
      // No provider is ready yet: the wait is re-armed for a's reset.
      ready = [];
      [...e.timers.values()].at(-1)?.fn();
      await settle();
      expect([...e.timers.values()].at(-1)?.ms).toBe(60_000);
      // At the reset the runner is draining: the retry fails.
      ready = ["opencode"];
      fail = true;
      clock = now + 60_001;
      [...e.timers.values()].at(-1)?.fn();
      await settle();
      await settle();
      expect(rejections).toEqual([]);
      expect(e.logs.some((line) => line.includes("the runner is draining"))).toBe(true);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("waits for a reset more than a timer's limit away in steps instead of retrying at once", async () => {
    let clock = now;
    let checks = 0;
    const e = env({
      clock: () => clock,
      ready: async () => {
        checks++;
        return ["opencode"];
      },
    });
    const month = 30 * 24 * 60 * 60_000;
    e.switcher.sending(session(), input, "user");
    // a hits a month-long limit: the switch goes to b.
    e.switcher.onEvents([failed(later(month))]);
    await e.switcher.idle();
    // b hits it too: the message waits for the reset a month away.
    e.switcher.onEvents([failed(later(month))]);
    await e.switcher.idle();
    expect(e.timers.size).toBe(1);
    const first = [...e.timers.values()][0];
    // A timer takes at most MAX_TIMER_MS: a month is armed in steps.
    expect(first?.ms).toBe(MAX_TIMER_MS);
    // The first step fires after MAX_TIMER_MS (as Node fires a longer delay, at once): the
    // wait is armed again for the rest of the time, without retrying the message (which would
    // arm it again, in a loop, until the limit passes).
    const checksAtWait = checks;
    clock = now + MAX_TIMER_MS;
    first?.fn();
    await settle();
    expect(checks).toBe(checksAtWait);
    expect([...e.timers.values()].at(-1)?.ms).toBe(month - MAX_TIMER_MS);
    // At the reset the retry runs once and puts the message back on a.
    clock = now + month + 1;
    [...e.timers.values()].at(-1)?.fn();
    await settle();
    expect(e.updates.at(-1)).toEqual({ id: "s1", req: { model: "a", effort: null } });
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

  it("does not let a pending switch's timeout keep the server alive, and clears it on shutdown", async () => {
    const released: string[] = [];
    const e = env({
      // The switch hangs on the readiness check, so its timeout stays armed.
      ready: () => new Promise<string[]>(() => {}),
      continuations: {
        hold: () => {},
        takenOver: () => {},
        release: (id, turn) => void released.push(`${id}:${turn}`),
      },
    });
    e.switcher.onEvents([failed()]);
    await settle();
    expect(e.timers.size).toBe(1);
    // The two-minute timeout is unref'd: on its own it can't keep the process alive.
    expect(e.unrefed).toEqual([0]);
    // Shutdown clears it instead of waiting it out, and lets the failed turn go.
    e.switcher.dispose();
    expect(e.timers.size).toBe(0);
    await e.switcher.idle();
    expect(released).toEqual(["s1:u1"]);
  });

  it("releases the continuation when the fallback is refused", async () => {
    const takenOver: string[] = [];
    const released: string[] = [];
    const e = env({
      providers: [provider("opencode", [{ id: "a" }]), provider("other", [{ id: "x" }])],
      settings: [{ provider: "other", model: "x" }],
      ready: async () => ["opencode", "other"],
      continuations: {
        hold: () => {},
        takenOver: (id, turn) => void takenOver.push(`${id}:${turn}`),
        release: (id, turn) => void released.push(`${id}:${turn}`),
      },
    });
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.switcher.idle();
    // The move to another provider was needed, but the role could not make it (another
    // change of it is under way, or a turn runs again): nothing continued the failed turn.
    expect(e.fallBack).toHaveBeenCalled();
    expect(takenOver).toEqual([]);
    expect(released).toEqual(["s1:u1"]);
    // Its message is not lost: it goes back in the session's queue.
    expect(e.queued).toEqual([{ id: "s1", messages: [{ input, from: "user" }] }]);
  });

  it("does not queue the message again while it is still being delivered", async () => {
    const released: string[] = [];
    const e = env({
      providers: [provider("opencode", [{ id: "a" }]), provider("other", [{ id: "x" }])],
      settings: [{ provider: "other", model: "x" }],
      ready: async () => ["opencode", "other"],
      // The failed turn's message is still on its way to the runner (the turn failed before
      // its delivery resolved): the fallback is refused for it.
      delivering: () => true,
      continuations: {
        hold: () => {},
        takenOver: () => {},
        release: (id, turn) => void released.push(`${id}:${turn}`),
      },
    });
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.switcher.idle();
    expect(e.fallBack).toHaveBeenCalled();
    expect(released).toEqual(["s1:u1"]);
    // That delivery already carries the message: queueing it again would send it twice.
    expect(e.queued).toEqual([]);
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

  it("moves a role whose start failed to another ready provider", async () => {
    const e = env({
      providers: [provider("opencode", [{ id: "a" }]), provider("other", [{ id: "x" }])],
      ready: async () => ["opencode", "other"],
    });
    await e.switcher.startFailed(session());
    expect(e.fallBack).toHaveBeenCalledTimes(1);
    const [from, plan, , why] = e.fallBack.mock.calls[0] as unknown as [
      Session,
      { provider: string; model: string; fallback: { limited: Record<string, string> } },
      unknown,
      string,
    ];
    expect(from.id).toBe("s1");
    expect(plan.provider).toBe("other");
    expect(plan.model).toBe("x");
    // The provider that could not start it is skipped, as one at its limit would be.
    expect(plan.fallback.limited["opencode::a"]).toBeTruthy();
    expect(why).toBe("failed");
    expect(e.inbox.length).toBe(0);
  });

  it("says once what to fix when no provider can start the role", async () => {
    const e = env({
      providers: [provider("codex", [{ id: "a" }])],
      ready: async () => [],
      providerMessage: (id) =>
        id === "codex" ? "Codex is not signed in: run `codex login`" : null,
    });
    const failedStart = session({ provider: "codex", model: "a" });
    await e.switcher.startFailed(failedStart);
    await e.switcher.startFailed(failedStart);
    expect(e.fallBack).not.toHaveBeenCalled();
    expect(e.inbox.length).toBe(1);
    const item = e.inbox[0] as { id: string; title: string; body: string; priority: string };
    expect(item.id).toContain("codex");
    expect(item.title).toContain("codex");
    expect(item.body).toContain("codex login");
    expect(item.priority).toBe("high");
  });
});
