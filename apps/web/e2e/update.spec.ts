import { expect, test } from "@playwright/test";
import { startUpdateEnv, type UpdateEnv } from "./support/update-env";

/**
 * FORK-ONLY (#45): a published-style CodeDen pointed at a local fake npm registry must
 * never ask it for `codeden`, never show an update banner and never install the
 * registry's newer version. The desktop app's updater (this fork's GitHub Releases) is
 * covered by `apps/desktop/e2e/updates.spec.ts` and the server's desktop tests.
 */
let env: UpdateEnv;

test.beforeAll(async () => {
  env = await startUpdateEnv();
  const res = await fetch(`${env.origin}/api/setup/complete`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.token}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(res.ok).toBe(true);
});

test.afterAll(async () => {
  await env?.stop();
});

test("no banner, no registry ask, running version unchanged", async ({ page }) => {
  test.setTimeout(120_000);
  const status = await (
    await page.request.get(`${env.origin}/api/updates?refresh=1`, {
      headers: { authorization: `Bearer ${env.token}` },
    })
  ).json();
  expect(status).toMatchObject({
    current: env.current,
    latest: null,
    updateAvailable: false,
    enabled: false,
    state: "idle",
  });
  expect(status.command).not.toContain("npm i -g codeden");

  await page.goto(env.launchUrl);
  await expect(page.getByTestId("update-banner")).toHaveCount(0);

  const health = await (await page.request.get(`${env.origin}/api/health`)).json();
  expect(health.version).toBe(env.current);
  expect(env.registry.requests.filter((r) => r.includes("/codeden"))).toEqual([]);
});
