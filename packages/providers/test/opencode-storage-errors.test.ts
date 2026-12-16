import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, SessionOptions } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderSession } from "../src/adapter";
import { OpenCodeAdapter } from "../src/opencode/adapter";
import { validateEventStream } from "../src/replay/validate";

// Issue #10: every OpenCode server shares one SQLite database, and under load a write
// fails with "Failed to execute statement" or "Storage is in use by another process".
// These failures are temporary, but CodeDen reported them as fatal, so the turn died.

const fakeOpenCode = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-opencode", "opencode.mjs"),
};

const sessions: ProviderSession[] = [];

function options(dir: string): SessionOptions {
  return {
    sessionId: "s1",
    role: "agent",
    cwd: dir,
    autonomy: "auto",
    mcpServers: [],
    additionalDirectories: [],
    planMode: false,
  };
}

const isRootEnd = (e: AgentEvent) =>
  (e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.interrupted") &&
  e.threadId.endsWith(":thread-root");

class Reader {
  readonly all: AgentEvent[] = [];
  private readonly it: AsyncIterator<AgentEvent>;

  constructor(private readonly session: ProviderSession) {
    this.it = session.events[Symbol.asyncIterator]();
  }

  async until(match: (e: AgentEvent) => boolean, timeoutMs = 8000): Promise<AgentEvent> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const next = await Promise.race([
        this.it.next(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("timed out waiting for an event")),
            deadline - Date.now(),
          ),
        ),
      ]);
      if (next.done) throw new Error("event stream ended");
      this.all.push(next.value);
      if (match(next.value)) return next.value;
    }
  }

  async turn(text: string): Promise<AgentEvent[]> {
    const from = this.all.length;
    await this.session.send({ text, attachments: [] });
    await this.until(isRootEnd);
    return this.all.slice(from);
  }
}

async function open() {
  const dir = mkdtempSync(join(tmpdir(), "codeden-opencode-storage-"));
  const adapter = new OpenCodeAdapter({
    executable: fakeOpenCode,
    noGuardPlugin: true,
    catalog: { pollMs: 10, settlePolls: 2 },
  });
  const session = await adapter.openSession(options(dir));
  sessions.push(session);
  return { session, reader: new Reader(session), dir };
}

beforeEach(() => {
  process.env.FAKE_OPENCODE_STATE = join(mkdtempSync(join(tmpdir(), "codeden-oc-")), "state.json");
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  delete process.env.FAKE_OPENCODE_STATE;
});

describe("OpenCode storage errors", () => {
  it.each([
    ["statement", "Failed to execute statement: database is locked"],
    ["storage", "Storage is in use by another process"],
  ])("reports %s as a temporary failure, so the session is continued", async (keyword, message) => {
    const { reader } = await open();
    const events = await reader.turn(keyword);
    expect(events.at(-1)).toMatchObject({
      type: "turn.failed",
      error: { message, kind: "transient" },
    });
    expect(validateEventStream(reader.all)).toEqual([]);
  });
});
