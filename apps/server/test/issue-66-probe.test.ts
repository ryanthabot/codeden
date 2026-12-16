import {
  agentEventToNewEvent,
  defaultSettings,
  type ProviderInfo,
  type Settings,
  type UserInput,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoleLimitSwitch } from "../src/services/orchestration/role-limit-switch";
import { AutoRetry } from "../src/services/sessions/auto-retry";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * Regression test for issue #66: a failed turn at a usage limit can be continued twice, by the
 * provider switch (which moves the session to another model and re-sends at once) and by the
 * automatic retry (which waits for the limit to reset). Only one continuation may be delivered.
 */

const T = "t-root";
const usage = (retryAt: string) => ({
  message: "Usage limit",
  kind: "usage_limit" as const,
  retryable: true,
  retryAt,
});

const provider = (id: string, models: string[]): ProviderInfo =>
  ({
    id,
    displayName: id,
    capabilities: { readOnly: true, reasoningEffort: true },
    models: models.map((m) => ({ id: m, label: m, efforts: [], isDefault: false })),
  }) as unknown as ProviderInfo;

describe("a failed turn at a usage limit", () => {
  let env: GithubEnv;
  let settings: Settings;

  beforeEach(() => {
    env = createGithubEnv();
    settings = defaultSettings();
  });
  afterEach(async () => {
    await env.close();
  });

  const setup = (opts: { models: string[]; switchUpdate?: () => Promise<void> }) => {
    const sent: UserInput[] = [];
    const queued: UserInput[] = [];
    const retry = new AutoRetry({
      db: env.db.db,
      store: env.store,
      repo: env.repo,
      inbox: env.inbox,
      settings: () => settings,
      send: async (_id, input) => {
        sent.push(input);
      },
      usageMarginMs: 0,
    });
    const session = env.addSession({
      status: "idle",
      provider: "opencode",
      model: "a",
      rootThreadId: T,
    });
    env.store.append([
      agentEventToNewEvent(session.id, {
        type: "thread.started",
        thread: { id: T },
      }),
    ]);
    const switcher = new RoleLimitSwitch({
      store: env.store,
      repo: env.repo,
      roles: { fallBack: vi.fn(async () => undefined) } as never,
      inbox: env.inbox,
      projects: { get: () => undefined } as never,
      settings: { get: () => settings } as never,
      runner: { providers: () => [provider("opencode", opts.models)] },
      sessions: {
        update: async (_id: string, _req: unknown) => {
          await opts.switchUpdate?.();
          return env.repo.get(session.id);
        },
        adoptQueued: (_id: string, messages: { input: UserInput }[]) => {
          for (const m of messages) queued.push(m.input);
        },
      } as never,
      continuations: retry,
      ready: async () => ["opencode"],
      timezone: () => "UTC",
    });
    // As in the server: the switch hears a failure before the automatic retry does.
    env.store.subscribe((events) => switcher.onEvents(events));
    retry.start();
    const fail = (retryAt: string) => {
      const turnId = "u1";
      env.store.append(
        [
          { type: "turn.started", threadId: T, turnId },
          { type: "turn.failed", threadId: T, turnId, error: usage(retryAt) },
        ].map((e) => agentEventToNewEvent(session.id, e as never)),
      );
    };
    return { switcher, retry, sent, queued, session, fail };
  };

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Poll until the condition holds, with a deadline generous for a loaded machine. */
  const until = async (check: () => boolean) => {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("timed out");
      await wait(10);
    }
  };

  it("continues it once when the switch and the automatic retry are due at once", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const e = setup({ models: ["a", "b"], switchUpdate: () => gate });
    // The limit reset is already past: the automatic retry is due at once, while the switch
    // still awaits its model update.
    e.fail(new Date(Date.now() - 60_000).toISOString());
    // The retry decides in a microtask after the failure. Let it run, then wait for what it
    // did before releasing the switch, so a loaded machine cannot let the switch win the
    // race: with the switch holding the turn the retry has sent nothing and has no timer;
    // without the hold it is due at once, and the wait lasts until it has actually sent.
    await Promise.resolve();
    await until(() => e.sent.length > 0 || e.retry.pending().length === 0);
    release();
    await e.switcher.idle();
    // A retry the switch let go must finish before counting too (its send lands before its
    // timer is cleared).
    await until(() => e.retry.pending().length === 0);
    e.retry.stop();
    expect(e.sent.length + e.queued.length).toBe(1);
  });

  it("still retries automatically when the switch finds no other model", async () => {
    const e = setup({ models: ["a"] });
    e.fail(new Date(Date.now() - 60_000).toISOString());
    await e.switcher.idle();
    // The switch releases the turn: wait for the retry to send instead of a fixed sleep.
    await until(() => e.sent.length === 1);
    e.retry.stop();
    expect(e.queued).toEqual([]);
    expect(e.sent.length).toBe(1);
  });
});
