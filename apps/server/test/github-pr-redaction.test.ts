import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * The title, body and commit message come from the agent (`create_pull_request`) and can quote
 * code, logs or config with a token in it. They are stored on GitHub and in the repository's
 * commit history, so they must be redacted before they leave the app (#262).
 */

let env: GithubEnv;
const TOKEN = "ghp_16C7e42F292c6912E7710c838347Ae178B4a";

beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

describe("pull request text", () => {
  it("redacts secrets from the title, body and commit message", async () => {
    const session = env.addSession();
    env.dirtyFiles = ["src/app.ts"];

    const result = await env.service.createPullRequest(session.id, {
      title: `fix: use ${TOKEN}`,
      body: `The token was ${TOKEN} in src/app.ts.`,
      commitMessage: `fix: drop ${TOKEN}`,
    });

    const commit = env.runnerCalls.find((c) => c.name === "git.commit");
    expect.soft(commit).toMatchObject({ message: expect.not.stringContaining(TOKEN) });
    const opened = env.gh.issues.get(result.number);
    expect.soft(opened?.title).not.toContain(TOKEN);
    expect.soft(opened?.body).not.toContain(TOKEN);
    expect.soft(opened?.title).toContain("[redacted]");
    expect.soft(opened?.body).toContain("src/app.ts");

    // Updating the open PR goes through the same boundary.
    await env.service.createPullRequest(session.id, {
      title: `fix: again ${TOKEN}`,
      body: `Still ${TOKEN}.`,
    });
    const updated = env.gh.issues.get(result.number);
    expect.soft(updated?.title).not.toContain(TOKEN);
    expect.soft(updated?.body).not.toContain(TOKEN);
  });

  it("redacts CodeDen's install token, which has no key or shape around it", async () => {
    const session = env.addSession();
    env.dirtyFiles = ["src/app.ts"];
    const install = env.installToken;

    const result = await env.service.createPullRequest(session.id, {
      title: `fix: stop leaking ${install}`,
      body: `Reproduced with the install token ${install} in the header.`,
      commitMessage: `fix: drop ${install}`,
    });

    const commit = env.runnerCalls.find((c) => c.name === "git.commit");
    expect.soft(commit).toMatchObject({ message: expect.not.stringContaining(install) });
    const opened = env.gh.issues.get(result.number);
    expect.soft(opened?.title).not.toContain(install);
    expect.soft(opened?.body).not.toContain(install);
    expect.soft(opened?.title).toContain("[redacted]");
  });
});
