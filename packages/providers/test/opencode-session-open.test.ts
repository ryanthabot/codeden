import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type OpenCodeClient, OpenCodeHttpError } from "../src/opencode/client";
import {
  OpenCodeModelChoice,
  openOrResume,
  SESSION_OPEN_ATTEMPTS,
} from "../src/opencode/session-open";

// Issue #61: OpenCode's shared SQLite database is locked while several sessions start, and the
// 500 for that ("Failed to execute statement") failed the whole session start.

/** A client whose POST /api/session fails with `fail(attempt)` while that returns an error. */
function stubClient(fail: (attempt: number) => Error | undefined) {
  const calls = { create: 0, patch: 0 };
  const client = {
    baseUrl: "http://127.0.0.1:0",
    get: async <T>(path: string): Promise<T> => {
      if (path === "/api/model") return { data: [] } as T;
      if (path === "/api/model/default") return { data: null } as T;
      throw new Error(`unexpected GET ${path}`);
    },
    post: async <T>(path: string): Promise<T> => {
      if (path !== "/api/session") throw new Error(`unexpected POST ${path}`);
      calls.create += 1;
      const error = fail(calls.create);
      if (error) throw error;
      return { data: { id: `ses_${calls.create}` } } as T;
    },
    patch: async <T>(): Promise<T> => {
      calls.patch += 1;
      return {} as T;
    },
    delete: async <T>(): Promise<T> => ({}) as T,
    request: async <T>(): Promise<T> => ({}) as T,
    subscribe: async (): Promise<void> => {},
  };
  return { client: client as unknown as OpenCodeClient, calls };
}

const busy = (message = "Failed to execute statement: database is locked") =>
  new OpenCodeHttpError(500, `POST /api/session: ${message}`, { _tag: "UnknownError", message });

type ResumeCall = "get" | "patch" | "model";

/** A client resuming `ses_1`, where `fail(call, attempt)` decides which request fails. */
function stubResumeClient(fail: (call: ResumeCall, attempt: number) => Error | undefined) {
  const attempts: Record<ResumeCall, number> = { get: 0, patch: 0, model: 0 };
  const attempt = (call: ResumeCall) => {
    attempts[call] += 1;
    const error = fail(call, attempts[call]);
    if (error) throw error;
  };
  const client = {
    baseUrl: "http://127.0.0.1:0",
    get: async <T>(path: string): Promise<T> => {
      if (path === "/api/model") return { data: [] } as T;
      if (path === "/api/model/default") return { data: null } as T;
      if (path !== "/api/session/ses_1") throw new Error(`unexpected GET ${path}`);
      attempt("get");
      return { data: { id: "ses_1" } } as T;
    },
    post: async <T>(path: string): Promise<T> => {
      if (path !== "/api/session/ses_1/model") throw new Error(`unexpected POST ${path}`);
      attempt("model");
      return {} as T;
    },
    patch: async <T>(path: string): Promise<T> => {
      if (path !== "/api/session/ses_1") throw new Error(`unexpected PATCH ${path}`);
      attempt("patch");
      return {} as T;
    },
    delete: async <T>(): Promise<T> => ({}) as T,
    request: async <T>(): Promise<T> => ({}) as T,
    subscribe: async (): Promise<void> => {},
  };
  return { client: client as unknown as OpenCodeClient, attempts };
}

function options(client: OpenCodeClient) {
  return {
    client,
    resumeId: undefined,
    directory: mkdtempSync(join(tmpdir(), "codeden-opencode-open-")),
    models: new OpenCodeModelChoice(undefined, undefined),
    systemPrompt: undefined,
    adopt: () => {},
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OpenCode session creation", () => {
  it("retries while the database is busy, then creates one session", async () => {
    vi.useFakeTimers();
    const { client, calls } = stubClient((attempt) => (attempt <= 2 ? busy() : undefined));
    // Settled, not awaited yet: the retries wait on timers we advance below.
    const opening = openOrResume(options(client)).then(
      (opened) => ({ opened, error: undefined as unknown }),
      (error: unknown) => ({ opened: undefined, error }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await opening;
    expect(result.error).toBeUndefined();
    expect(result.opened).toMatchObject({ id: "ses_3" });
    expect(calls.create).toBe(3);
  });

  it("gives up after the bounded attempts, saying the database was busy", async () => {
    vi.useFakeTimers();
    const { client, calls } = stubClient(() => busy("Storage is in use by another process"));
    const opening = openOrResume(options(client)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await opening;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/database was busy/i);
    expect(calls.create).toBe(SESSION_OPEN_ATTEMPTS);
  });

  it("does not retry a non-storage error", async () => {
    const { client, calls } = stubClient(
      () =>
        new OpenCodeHttpError(401, "POST /api/session: Unauthorized", { message: "Unauthorized" }),
    );
    await expect(openOrResume(options(client))).rejects.toThrow(/Unauthorized/);
    expect(calls.create).toBe(1);
  });
});

// Issue #84: resuming an existing session (GET, PATCH permissions, POST model) had no retry,
// so the same busy database that #61 fixed for creation still failed the session start.
describe("OpenCode session resume", () => {
  it.each(["get", "patch", "model"] as const)(
    "retries %s while the database is busy, then resumes the session",
    async (failing) => {
      vi.useFakeTimers();
      const { client, attempts } = stubResumeClient((call, attempt) =>
        call === failing && attempt <= 2 ? busy() : undefined,
      );
      const opening = openOrResume({
        ...options(client),
        resumeId: "ses_1",
        models: new OpenCodeModelChoice("anthropic/claude-sonnet-4", undefined),
      }).then(
        (opened) => ({ opened, error: undefined as unknown }),
        (error: unknown) => ({ opened: undefined, error }),
      );
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await opening;
      expect(result.error).toBeUndefined();
      expect(result.opened).toMatchObject({ id: "ses_1" });
      expect(attempts[failing]).toBeGreaterThan(1);
    },
  );
});
