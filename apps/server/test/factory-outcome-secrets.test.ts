import type { FactoryItem, FactoryLoop, InboxItem, Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import { markStuck } from "../src/services/factory/outcomes";
import { revertBlocked } from "../src/services/factory/revert-blocked";
import type { NoticeDraft } from "../src/services/orchestration/notices";

/**
 * A stuck or blocked reason quotes an agent's error output, an audit line or a check detail. It
 * is shown in the inbox, the dark factory's recorded decision, the PM's notice, the pull request
 * comment and the loop's pause reason: none of them may carry a secret. The vision: "No token,
 * secret or credential appears in a log, transcript or commit".
 */

/** A GitHub token, one of the formats the redactor knows. */
const SECRET = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const BEARER = "abc123def456";
const PEM_KEY =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----";
/** The secret parts of `REASON`: none of them may leave the factory. */
const SECRETS = [SECRET, BEARER, "MIIEowIBAAKCAQEA1234"];
const REASON = `the audit printed GITHUB_TOKEN=${SECRET} and Authorization: Bearer ${BEARER}\n${PEM_KEY}`;

/** The loop's item, inbox, notices, comments and pause reason, over a scripted context. */
function stuckEnv(autonomyMode: "software_factory" | "dark_factory" = "software_factory") {
  let item = {
    id: "item-1",
    projectId: "p-app",
    title: "Add a counter",
    source: "issue",
    stage: "verifying",
    builderSessionId: "s-builder",
    issue: null,
    pr: { number: 7 },
    revertOf: null,
    checks: [],
  } as unknown as FactoryItem;
  const project = {
    id: "p-app",
    kind: "github",
    github: { defaultBranch: "main" },
    autonomyMode,
    factoryLimits: {},
  } as unknown as Project;
  const inbox = new Map<string, InboxItem>();
  const notices: NoticeDraft[] = [];
  const comments: string[] = [];
  const ctx = {
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    store: {
      item: (id: string) => (id === item.id ? item : undefined),
      updateItem: (_id: string, change: (i: FactoryItem) => FactoryItem) => {
        item = change(item);
        return item;
      },
    },
    inbox: {
      find: (id: string) => inbox.get(id),
      put: (i: InboxItem) => {
        inbox.set(i.id, i);
        return i;
      },
    },
    notify: (draft: NoticeDraft) => notices.push(draft),
    projects: { get: () => project },
    github: {
      comment: async (_projectId: string, _number: number, body: string) => {
        comments.push(body);
      },
    },
    log: () => {},
  } as unknown as FactoryContext;
  const loop = {
    projectId: "p-app",
    state: "running",
    pausedReason: null,
    consecutiveFailures: 0,
  } as unknown as FactoryLoop;
  return {
    ctx,
    loop,
    item: () => item,
    project,
    inbox,
    notices,
    comments,
  };
}

/** Every text that leaves the factory for this item, in one string. */
function published(env: ReturnType<typeof stuckEnv>, loop: FactoryLoop): string {
  return [
    env.item().reason ?? "",
    ...[...env.inbox.values()].flatMap((i) => [i.title, i.body ?? ""]),
    ...env.notices.map((n) => JSON.stringify(n)),
    ...env.comments,
    loop.pausedReason ?? "",
  ].join("\n");
}

describe("a stuck or blocked reason in the factory", () => {
  it.each(["software_factory", "dark_factory"] as const)(
    "reaches the inbox, the decision and the PM redacted (%s)",
    (mode) => {
      const env = stuckEnv(mode);
      const loop = markStuck(
        env.ctx,
        env.loop,
        env.item(),
        REASON,
        "Check the audit command and retry the item.",
      );
      const text = published(env, loop);
      expect(text).toContain("the audit printed GITHUB_TOKEN=[redacted]");
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    },
  );

  it("reaches the revert inbox item, its PR comment and the pause reason redacted", async () => {
    const env = stuckEnv();
    const loop = await revertBlocked(env.ctx, env.project, env.loop, env.item(), REASON);
    const text = published(env, loop);
    // What happened stays readable: the branch, the PR and the start of the reason.
    expect(text).toContain("main is red and the revert can't merge: the audit printed");
    expect(text).toContain("#7");
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });
});
