import type { GithubPr } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pullRequestBody } from "../src/services/github/pull-requests";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * The session title is model-written from the user's first message, so a token pasted there
 * must not reach GitHub: the evidence comment, the PR body and the merge follow-up footer all
 * quote it (#218).
 */

let env: GithubEnv;
const P = "p-gh";
const TOKEN = "ghp_16C7e42F292c6912E7710c838347Ae178B4a";
const TITLE = `Fix login with ${TOKEN}`;

beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

function mergedPr(sessionId: string): GithubPr {
  return {
    id: `${P}:2`,
    projectId: P,
    number: 2,
    title: "Fix the bug",
    state: "merged",
    url: "https://github.com/acme/widgets/pull/2",
    author: "octo",
    headBranch: "codeden/task-1",
    baseBranch: "main",
    headSha: "sha-1",
    checks: { state: "none", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
    reviewDecision: "none",
    reviews: [],
    mergeable: "unknown",
    linkedIssues: [1],
    commits: [],
    sessionId,
    createdAt: "2026-11-07T10:00:00.000Z",
    updatedAt: "2026-11-07T10:00:00.000Z",
    mergedAt: "2026-11-07T10:05:00.000Z",
    closedAt: "2026-11-07T10:05:00.000Z",
  };
}

describe("session labels sent to GitHub", () => {
  it("redacts the session title in the PR body footer", () => {
    const body = pullRequestBody("Fixes the bug.", null, { id: "s1", title: TITLE } as never);
    expect(body).not.toContain(TOKEN);
    expect(body).toContain("[redacted] (`s1`)");

    const plain = pullRequestBody("Fixes the bug.", null, {
      id: "s1",
      title: "Fix login",
    } as never);
    expect(plain).toContain("Fix login (`s1`)");
  });

  it("redacts the session title in the evidence comment footer", async () => {
    env.gh.addIssue();
    const session = env.addSession({
      title: TITLE,
      issue: { number: 1, url: "https://github.com/acme/widgets/issues/1" },
    });
    await env.service.attachEvidence(session.id, { summary: "Checked the login page." });
    const comment = env.gh.issues.get(1)?.comments.at(-1)?.body ?? "";
    expect(comment).toContain("Checked the login page.");
    expect(comment).not.toContain(TOKEN);
    expect(comment).toContain(`\`${session.id}\``);
  });

  it("redacts the session title in the merge follow-up comment", async () => {
    env.gh.addIssue({ title: "Bug" });
    const session = env.addSession({
      title: TITLE,
      issue: { number: 1, url: "https://github.com/acme/widgets/issues/1" },
    });
    env.service.start({ sync: false });
    env.store.append([
      { type: "pr.merged", sessionId: session.id, payload: { pr: mergedPr(session.id) } },
    ]);
    for (let i = 0; i < 100 && !env.gh.issues.get(1)?.comments.length; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const comment = env.gh.issues.get(1)?.comments.at(-1)?.body ?? "";
    expect(comment).toContain("Resolved by #2");
    expect(comment).not.toContain(TOKEN);
    expect(comment).toContain(`\`${session.id}\``);
  });

  // CodeDen's install token is random with no key or shape around it, so only the
  // caller-known value masks it (#293).
  it("redacts the install token in the PR body footer", () => {
    const install = env.installToken;
    const body = pullRequestBody(
      "Fixes the bug.",
      null,
      { id: "s1", title: `Fix login with ${install}` } as never,
      [install],
    );
    expect(body).not.toContain(install);
    expect(body).toContain("[redacted] (`s1`)");
  });

  it("redacts the install token in the evidence comment footer", async () => {
    const install = env.installToken;
    env.gh.addIssue();
    const session = env.addSession({
      title: `Fix login with ${install}`,
      issue: { number: 1, url: "https://github.com/acme/widgets/issues/1" },
    });
    await env.service.attachEvidence(session.id, { summary: "Checked the login page." });
    const comment = env.gh.issues.get(1)?.comments.at(-1)?.body ?? "";
    expect(comment).not.toContain(install);
    expect(comment).toContain(`\`${session.id}\``);
  });

  it("redacts the install token in the merge follow-up comment", async () => {
    const install = env.installToken;
    env.gh.addIssue({ title: "Bug" });
    const session = env.addSession({
      title: `Fix login with ${install}`,
      issue: { number: 1, url: "https://github.com/acme/widgets/issues/1" },
    });
    env.service.start({ sync: false });
    env.store.append([
      { type: "pr.merged", sessionId: session.id, payload: { pr: mergedPr(session.id) } },
    ]);
    for (let i = 0; i < 100 && !env.gh.issues.get(1)?.comments.length; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const comment = env.gh.issues.get(1)?.comments.at(-1)?.body ?? "";
    expect(comment).toContain("Resolved by #2");
    expect(comment).not.toContain(install);
    expect(comment).toContain(`\`${session.id}\``);
  });
});
