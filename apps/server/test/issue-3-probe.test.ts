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
 * Regression test for issue #3: an agent session that hits a usage limit moves to the next
 * model of its provider and carries its work on there at once, instead of waiting for the
 * limited model's reset.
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

const session = (): Session =>
  ({
    id: "s1",
    role: "agent",
    projectId: null,
    provider: "opencode",
    model: "opencode/x",
    status: "failed",
    rootThreadId: "t1",
  }) as Session;

function env() {
  let current = session();
  let meta: StoredStartMeta | null = null;
  const updates: { id: string; req: unknown }[] = [];
  const queued: { messages: { input: { text: string }; from: string }[] }[] = [];
  const switcher = new RoleLimitSwitch({
    store: { append: () => {} } as never,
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
            agent: { provider: "opencode", model: "opencode/x" },
          },
        }),
    } as never,
    runner: {
      providers: () => [
        provider("opencode", ["opencode/x", "opencode-go/x"]),
        provider("opencode-go", ["opencode-go/x"]),
      ],
    },
    sessions: {
      update: async (id: string, req: Partial<Session>) => {
        updates.push({ id, req });
        current = { ...current, ...req } as Session;
        return current;
      },
      adoptQueued: (_id: string, messages: { input: { text: string }; from: string }[]) =>
        void queued.push({ messages }),
    } as never,
    ready: async () => ["opencode", "opencode-go"],
    timezone: () => "UTC",
    now: () => now,
    setTimer: () => 0,
    clearTimer: () => {},
  });
  return { switcher, updates, queued };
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

describe("an agent session at a usage limit", () => {
  it("moves to the next model of its provider and carries its work on there", async () => {
    const e = env();
    e.switcher.sending(session(), input, "user");
    e.switcher.onEvents([failed()]);
    await e.switcher.idle();
    expect(e.updates).toEqual([{ id: "s1", req: { model: "opencode-go/x", effort: null } }]);
    // The failed work runs again on the new model now, not at the old model's reset.
    const queued = e.queued[0];
    expect(queued?.messages.length).toBe(1);
    expect(queued?.messages[0]?.from).toBe("codeden");
    expect(queued?.messages[0]?.input.text).toContain("continue where you left off");
  });
});
