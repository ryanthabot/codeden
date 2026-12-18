import type { FactoryItem, ReviewVerdictInit } from "@codeden/contracts";
import { ReviewVerdict } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { redactStoredReviews } from "../src/services/factory/review-backfill";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * A secret an audit or a reviewer finds stays inside the factory: it never reaches the public
 * pull request comment, the item's merge-check details or its failure reason (which the PM's
 * status and digest show). The vision: "No token, secret or credential appears in a log,
 * transcript or commit".
 */

/** A GitHub token, one of the formats the redactor knows. */
const SECRET = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
/** CodeDen's own MCP token format. */
const MCP_TOKEN = "cdm_0123456789abcdefghijklmnopqrstuvwxyzABCD";
const BEARER = "abc123def456";
const PEM_KEY =
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1234\n-----END RSA PRIVATE KEY-----";

let env: FactoryEnv;
afterEach(() => env?.close());

const APPROVE: ReviewVerdictInit = {
  verdict: "approve",
  summary: "Meets the criteria",
  criteria: [{ criterion: "Counter increments", met: true }],
  vision: { aligned: true },
  tests: { adequate: true },
  security: { concerns: [] },
};

/** The software factory with auto-merge, and the tuning the test needs. */
const enable = (tuning: object = {}) =>
  env.factory.setMode(env.project.id, {
    mode: "software_factory",
    limits: { ...env.project.factoryLimits, autoMerge: true },
    tuning,
  } as Parameters<FactoryEnv["factory"]["setMode"]>[1]);

const tick = () => env.factory.tick(env.project.id);
const item = (id: string) => env.factory.data.item(id) as FactoryItem;

/** A classified feature, already analyzed, waiting for an agent. */
function backlogItem(title = "Add a counter"): FactoryItem {
  return env.factory.data.createItem({
    projectId: env.project.id,
    workKey: `issue:${Math.floor(Math.random() * 1000) + 1}`,
    title,
    summary: "Users want to count things",
    source: "discovery",
    stage: "backlog",
    type: "feature",
    investigation: {
      kind: "analysis",
      outcome: "implement",
      summary: "Missing",
      details: "A counter",
      testPath: null,
      at: new Date().toISOString(),
    },
    score: 0.5,
    acceptanceCriteria: ["Counter increments"],
    issue: { number: 3, url: "https://github.com/acme/app/issues/3", title },
  });
}

/** The head of the PR `toVerifying` opened, which the local audit's checkout reads must match. */
let prHead = "";

/** Build an item until its PR is in verification (its checks run on the way). */
async function toVerifying(it: FactoryItem) {
  await tick();
  const sessionId = item(it.id).builderSessionId as string;
  const pr = env.gh.openPr({
    sessionId,
    title: it.title,
    files: ["src/counter.ts", "test/counter.test.ts"],
  });
  prHead = pr.headSha ?? "";
  await env.setStatus(sessionId, "idle");
  await tick();
  return item(it.id);
}

/** The local audit's checkout reads for a clean worktree at the PR head, or null for others. */
function cleanCheckout(command: string, args: string[]) {
  if (command !== "git") return null;
  const result = {
    code: 0,
    stdout: args[0] === "rev-parse" ? `${prHead}\n` : "",
    stderr: "",
    notFound: false,
    timedOut: false,
    path: null,
  };
  return args[0] === "rev-parse" || args[0] === "status" ? result : null;
}

/** Every public and recorded text of the item: comments, reason, checks and PM notices. */
function published(id: string): string {
  return [
    ...env.gh.comments.map((c) => c.body),
    item(id).reason ?? "",
    ...item(id).checks.map((c) => c.detail ?? ""),
    ...env.notices.map((n) => JSON.stringify(n)),
  ].join("\n");
}

describe("factory secrets", () => {
  it("redacts a secret the audit prints from its detail and the PR comment", async () => {
    env = createFactoryEnv({
      exec: async (command, args) =>
        cleanCheckout(command, args) ?? {
          code: 1,
          stdout: `GITHUB_TOKEN=${SECRET}`,
          stderr: "",
          notFound: false,
          timedOut: false,
          path: null,
        },
    });
    await enable({ auditCommand: "fake-audit --all", maxFixAttempts: 0 });
    const it1 = backlogItem();
    await toVerifying(it1);

    expect(env.execs.map((e) => e.command)).toContain("fake-audit");
    const all = published(it1.id);
    expect(all).toContain("Audit failed");
    expect(all).toContain("GITHUB_TOKEN=[redacted]");
    expect(all).not.toContain(SECRET);
  });

  it("redacts the text fields of a verdict where it is stored", async () => {
    env = createFactoryEnv();
    await enable({ maxReviewRounds: 1 });
    const verifying = await toVerifying(backlogItem());
    const reviewer = env.repo.get(verifying.reviewerSessionId as string);
    await env.factory.submitReview(
      reviewer,
      ReviewVerdict.parse({
        ...APPROVE,
        verdict: "request_changes",
        summary: `src/auth.ts:12 logs this header:\nAuthorization: Bearer ${BEARER}\n${PEM_KEY}`,
        criteria: [
          {
            criterion: `The counter never logs ${SECRET}`,
            met: false,
            note: `Line 3 prints ${SECRET}`,
          },
        ],
        vision: { aligned: false, note: `It stores ${SECRET}` },
        tests: { adequate: false, note: `No test covers ${SECRET}` },
        security: { concerns: [`src/config.ts:40 holds ${MCP_TOKEN}`] },
        followUps: [{ title: `Rotate ${SECRET}` }],
      }),
    );

    // The stored verdict is what the panel, the builder's revise prompt and the follow-up
    // issues read: the secret must already be gone there.
    const stored = JSON.stringify(item(verifying.id).review);
    expect(stored).toContain("[redacted]");
    // What it found and where stays readable.
    expect(stored).toContain("src/auth.ts:12");
    expect(stored).toContain("src/config.ts:40");
    for (const secret of [SECRET, MCP_TOKEN, BEARER, "MIIEowIBAAKCAQEA1234"])
      expect(stored).not.toContain(secret);
  });

  it("redacts a verdict stored before the redaction fix, once", () => {
    env = createFactoryEnv();
    const old = backlogItem();
    // What a version before #141 stored: the reviewer's text as it came, in an older shape
    // (no criteria or lessons, which today's schema fills in).
    env.factory.data.updateItem(old.id, (i) => ({
      ...i,
      review: {
        verdict: "request_changes",
        summary: `src/auth.ts:12 logs this header:\nAuthorization: Bearer ${BEARER}`,
        vision: { aligned: false, note: `It stores ${SECRET}` },
        tests: { adequate: false },
        security: { concerns: [`src/config.ts:40 holds ${MCP_TOKEN}`] },
        lessons: [`Never log ${SECRET}`],
      } as unknown as NonNullable<FactoryItem["review"]>,
    }));
    const safe = backlogItem();
    env.factory.data.updateItem(safe.id, (i) => ({
      ...i,
      review: ReviewVerdict.parse({ ...APPROVE, summary: "The token is [redacted] in src/a.ts" }),
    }));
    const safeBefore = JSON.stringify(item(safe.id).review);

    // The pass the server runs on startup.
    env.factory.start();

    const stored = JSON.stringify(item(old.id).review);
    expect(stored).toContain("[redacted]");
    // What it found and where stays readable.
    expect(stored).toContain("src/auth.ts:12");
    expect(stored).toContain("src/config.ts:40");
    for (const secret of [SECRET, MCP_TOKEN, BEARER]) expect(stored).not.toContain(secret);
    // A verdict that was already redacted stays as it was.
    expect(JSON.stringify(item(safe.id).review)).toBe(safeBefore);

    // Idempotent: a second pass changes nothing and appends nothing.
    const head = env.store.headSeq();
    expect(redactStoredReviews(env.factory.ctx)).toBe(0);
    expect(env.store.headSeq()).toBe(head);
  });

  it("redacts a reproduction report where it is stored and commented", async () => {
    env = createFactoryEnv();
    await enable();
    const bug = env.gh.openIssue({
      projectId: env.project.id,
      title: "Save crashes on empty title",
      author: "codeden",
    });
    await tick();
    const id = env.factory.data.items(env.project.id).find((i) => i.issue?.number === bug.number)
      ?.id as string;
    const builder = env.repo.get(item(id).builderSessionId as string);
    await env.factory.reportReproduction(builder, {
      reproduced: true,
      summary: `save('') throws while reading ${SECRET}`,
      steps: `GITHUB_TOKEN=${SECRET}\npnpm test`,
      evidence: `Authorization: Bearer ${SECRET}`,
      testPath: "test/save.test.ts",
    });

    const stored = JSON.stringify(item(id).investigation);
    const commented = env.gh.comments.map((c) => c.body).join("\n");
    for (const text of [stored, commented]) {
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(SECRET);
    }
    // Ordinary text stays readable.
    expect(stored).toContain("save('') throws while reading");
    expect(commented).toContain("test/save.test.ts");
  });

  it("redacts a not-reproduced stop's summary, reason and comment", async () => {
    env = createFactoryEnv();
    await enable();
    const bug = env.gh.openIssue({
      projectId: env.project.id,
      title: "Login fails sometimes",
      author: "codeden",
      labels: ["bug"],
    });
    await tick();
    const id = env.factory.data.items(env.project.id).find((i) => i.issue?.number === bug.number)
      ?.id as string;
    await env.factory.reportReproduction(env.repo.get(item(id).builderSessionId as string), {
      reproduced: false,
      summary: `Logs in every time with ${SECRET}`,
      steps: `curl -H "Authorization: Bearer ${SECRET}"`,
    });

    expect(item(id).reason).toContain("[redacted]");
    expect(item(id).reason).not.toContain(SECRET);
    const all = published(id);
    expect(all).toContain("Logs in every time with");
    expect(all).not.toContain(SECRET);
  });

  it("redacts an analysis spec, summary and stop reason before storing and commenting", async () => {
    env = createFactoryEnv();
    await enable();
    const open = (title: string) =>
      env.gh.openIssue({
        projectId: env.project.id,
        title,
        author: "codeden",
        labels: ["enhancement"],
      });
    const feat = open("Add CSV export");
    await tick();
    const id = env.factory.data.items(env.project.id).find((i) => i.issue?.number === feat.number)
      ?.id as string;
    await env.factory.submitAnalysis(env.repo.get(item(id).builderSessionId as string), {
      decision: "implement",
      summary: `Not there yet, see ${SECRET}`,
      spec: `An Export button.\nAPI_TOKEN=abc123\n${SECRET}`,
      acceptanceCriteria: [`The client never logs ${SECRET}`],
    });

    const stored = JSON.stringify(item(id));
    expect(stored).toContain("API_TOKEN=[redacted]");
    expect(stored).toContain("An Export button.");
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("abc123");
    expect(env.gh.comments.map((c) => c.body).join("\n")).not.toContain(SECRET);

    const unclear = open("Add a webhook");
    await tick();
    const did = env.factory.data
      .items(env.project.id)
      .find((i) => i.issue?.number === unclear.number)?.id as string;
    await env.factory.submitAnalysis(env.repo.get(item(did).builderSessionId as string), {
      decision: "needs_info",
      summary: `Which endpoint? It needs ${SECRET}`,
    });
    expect(item(did).reason).toContain("[redacted]");
    expect(item(did).reason).not.toContain(SECRET);
    expect(published(did)).not.toContain(SECRET);
  });

  it("redacts a maintainer's spec feedback where it is stored and commented", async () => {
    env = createFactoryEnv();
    await enable({ specApproval: true });
    const feat = env.gh.openIssue({
      projectId: env.project.id,
      title: "Add CSV export",
      author: "codeden",
      labels: ["enhancement"],
    });
    await tick();
    const id = env.factory.data.items(env.project.id).find((i) => i.issue?.number === feat.number)
      ?.id as string;
    await env.factory.submitAnalysis(env.repo.get(item(id).builderSessionId as string), {
      decision: "implement",
      summary: "Missing",
      spec: "An Export button",
      acceptanceCriteria: ["Exports"],
    });
    expect(item(id).specApproval?.state).toBe("pending");

    await env.factory.decideSpec(env.project.id, id, {
      decision: "request_changes",
      feedback: `Please also export the audit log, it uses ${SECRET}`,
    });

    const stored = JSON.stringify(item(id).specApproval);
    const commented = env.gh.comments.map((c) => c.body).join("\n");
    for (const text of [stored, commented]) {
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(SECRET);
    }
    // The rest of the feedback stays readable, so the builder knows what to change.
    expect(stored).toContain("Please also export the audit log");
    expect(commented).toContain("Please also export the audit log");

    // The builder's revision prompt reads the stored feedback: it carries the redacted text.
    await env.setStatus(item(id).builderSessionId as string, "idle");
    await tick();
    const prompt = env.messages.map((m) => m.text).join("\n");
    expect(prompt).toContain("Revise the spec");
    expect(prompt).toContain("Please also export the audit log");
    expect(prompt).not.toContain(SECRET);
  });

  it("redacts the scout's filed issue text where it is posted and stored", async () => {
    env = createFactoryEnv();
    await env.factory.setMode(env.project.id, {
      mode: "dark_factory",
      limits: { ...env.project.factoryLimits, autoMerge: true },
      tuning: { minBacklog: 2 },
    } as Parameters<FactoryEnv["factory"]["setMode"]>[1]);
    await tick();
    const scout = env.repo.get(
      (await env.factory.status(env.project.id)).scout?.sessionId as string,
    );
    const request = {
      title: `Rotate the leaked token ${SECRET}`,
      summary: `src/auth.ts:12 logs ${SECRET}`,
      type: "bug" as const,
      priority: "normal" as const,
      acceptanceCriteria: [`The client never logs ${SECRET}`],
    };
    const filed = await env.factory.fileIssue(scout, request);

    const posted = env.gh.issues.find((i) => i.number === filed.issue?.number);
    const saved = JSON.stringify(env.factory.data.item(filed.itemId));
    for (const text of [posted?.title ?? "", posted?.body ?? "", saved]) {
      expect(text).toContain("[redacted]");
      expect(text).not.toContain(SECRET);
    }
    // What it is about stays readable.
    expect(posted?.body).toContain("src/auth.ts:12");

    // A retry of the same call (its answer never arrived) returns the filed issue, not a new one:
    // the dedupe compares the same redacted title that was stored.
    const retried = await env.factory.fileIssue(scout, request);
    expect(retried.itemId).toBe(filed.itemId);
    expect(env.gh.issues.filter((i) => i.title.includes("Rotate the leaked token"))).toHaveLength(
      1,
    );

    // Ordinary text is posted and stored as the scout wrote it.
    const plain = await env.factory.fileIssue(scout, {
      title: "Add a keyboard shortcut",
      summary: "No way to open the palette from the keyboard",
      type: "feature",
      priority: "normal",
      acceptanceCriteria: ["Ctrl+K opens the palette"],
    });
    const plainPosted = env.gh.issues.find((i) => i.number === plain.issue?.number);
    expect(plainPosted?.title).toBe("Add a keyboard shortcut");
    expect(plainPosted?.body ?? "").toContain("No way to open the palette from the keyboard");
    expect(plainPosted?.body ?? "").toContain("- [ ] Ctrl+K opens the palette");
    expect(env.factory.data.item(plain.itemId)?.summary).toBe(
      "No way to open the palette from the keyboard",
    );
  });
  it("redacts a PEM key whose BEGIN line is cut away from the audit tail", async () => {
    env = createFactoryEnv({
      exec: async (command, args) =>
        cleanCheckout(command, args) ?? {
          code: 1,
          stdout:
            "-----BEGIN RSA PRIVATE KEY-----\n" +
            "AAAAAAAAAAAAAAAAAAAA\n" +
            "MIIEowIBAAKCAQEA1234\n" +
            "BBBBBBBBBBBBBBBBBBBB",
          stderr: "",
          notFound: false,
          timedOut: false,
          path: null,
        },
    });
    await enable({ auditCommand: "fake-audit --all", maxFixAttempts: 0 });
    const it1 = backlogItem();
    await toVerifying(it1);

    expect(env.execs.map((e) => e.command)).toContain("fake-audit");
    const all = published(it1.id);
    expect(all).toContain("Audit failed");
    expect(all).not.toContain("MIIEowIBAAKCAQEA1234");
  });

  it("redacts a secret a reviewer quotes from its checks, reason and the PR comment", async () => {
    env = createFactoryEnv();
    await enable({ maxReviewRounds: 1 });
    const verifying = await toVerifying(backlogItem());
    const reviewer = env.repo.get(verifying.reviewerSessionId as string);
    env.factory.submitReview(
      reviewer,
      ReviewVerdict.parse({
        ...APPROVE,
        verdict: "request_changes",
        summary: `src/auth.ts:12 logs this header:\nAuthorization: Bearer ${BEARER}\n${PEM_KEY}`,
        security: { concerns: [`src/config.ts:40 holds ${MCP_TOKEN}`] },
      }),
    );
    await tick();

    const all = published(verifying.id);
    expect(all).toContain("request_changes");
    // What it found and where stays readable; the secret itself never does.
    expect(all).toContain("src/auth.ts:12");
    expect(all).toContain("src/config.ts:40");
    expect(all).toContain("[redacted]");
    for (const secret of [BEARER, MCP_TOKEN, "MIIEowIBAAKCAQEA1234"]) {
      expect(all).not.toContain(secret);
    }
  });
});
