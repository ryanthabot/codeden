import type { InboxItem, Session } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { FACTORY_STARTER } from "../src/services/factory/sessions";
import { INBOX_LIST_LIMIT } from "../src/services/inbox-service";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

describe("digest handled list past the inbox cap (#297)", () => {
  let env: FactoryEnv | undefined;
  afterEach(async () => {
    await env?.close();
    env = undefined;
  });

  it("lists a factory-handled failure older than the resolved inbox's newest 1000 rows", async () => {
    env = createFactoryEnv();
    const session = {
      id: "factory-session-1",
      projectId: env.project.id,
      role: "builder",
      startedBy: FACTORY_STARTER,
      purpose: "build",
      title: "Factory builder",
      rootThreadId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as unknown as Session;
    const before = env.inbox.raiseRunFailed(session, "turn", "boom");
    const handledId = before.id;
    // A busy factory keeps many newer resolved items: the capped list only sees the newest 1000.
    const after = Date.now();
    for (let i = 0; i < INBOX_LIST_LIMIT; i++) {
      const stamp = new Date(after + (i + 1) * 1000).toISOString();
      env.inbox.put({
        id: `inbox:resolved-filler:${i}`,
        kind: "message",
        status: "resolved",
        priority: "low",
        notify: "factory",
        title: `Filler ${i}`,
        body: null,
        projectId: env.project.id,
        sessionId: null,
        threadId: null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        createdAt: stamp,
        updatedAt: stamp,
        resolvedAt: stamp,
        resolution: { by: "codeden", note: "filler" },
      } as InboxItem);
    }
    // Premise: the factory-handled failure is older than the capped resolved list.
    expect(
      env.inbox.list({ projectId: env.project.id, status: "resolved" }).map((i) => i.id),
    ).not.toContain(handledId);
    const digest = await env.factory.digestNow(env.project.id);
    expect(digest.handled.map((h) => h.inboxItemId)).toContain(handledId);
  });
});
