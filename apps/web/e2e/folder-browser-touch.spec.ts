import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Folder browser tap targets (#73): on a coarse pointer the places and folder rows must be
 * 44px tall like the rest of the app, while a mouse keeps the compact 32px layout, and the
 * places row / folder list keep scrolling inside their own boxes on a phone.
 */
const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`global setup did not set ${name}`);
  return value;
};

async function api<T>(page: Page, method: string, path: string, body?: unknown): Promise<T> {
  const res = await page.request.fetch(`${env("CODEDEN_E2E_URL")}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${env("CODEDEN_E2E_TOKEN")}` },
    data: body,
  });
  expect(res.ok(), `${method} ${path}: ${res.status()} ${await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } as const;

/** Open the Add project dialog, whose folder picker is the folder browser on the web. */
async function openFolderBrowser(page: Page) {
  await page.goto(env("CODEDEN_E2E_LAUNCH_URL"));
  await page.locator("main").waitFor();
  await page.locator("main").getByRole("button", { name: "Add project" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const place = dialog.getByRole("button", { name: "Home", exact: true });
  await expect(place).toBeVisible();
  return { dialog, place };
}

async function height(locator: Locator): Promise<number> {
  await expect(locator).toBeVisible();
  return (await locator.boundingBox())?.height ?? 0;
}

async function check(page: Page) {
  await api(page, "POST", "/setup/complete", {});
  const { dialog, place } = await openFolderBrowser(page);
  const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);

  // The row for a visible folder, and its chevron, from the chevron's accessible label.
  const folder = "touch-target-check";
  const chevron = dialog.getByRole("button", { name: `Open ${folder}` });
  await expect(chevron).toBeVisible();
  const row = chevron.locator("xpath=..");
  const select = dialog.getByRole("button", { name: folder, exact: true });
  const placeHeight = await height(place);
  const rowHeight = await height(row);
  const selectHeight = await height(select);
  const chevronHeight = await height(chevron);

  if (coarse) {
    // The bug: places are 32px (pointer-coarse:min-h-8) and rows are 32px (h-8), not 44.
    expect
      .soft(placeHeight, "place button height on a coarse pointer")
      .toBeGreaterThanOrEqual(43.5);
    expect.soft(rowHeight, "folder row height on a coarse pointer").toBeGreaterThanOrEqual(43.5);
    expect
      .soft(selectHeight, "select-folder button height on a coarse pointer")
      .toBeGreaterThanOrEqual(43.5);
    expect
      .soft(chevronHeight, "open-folder button height on a coarse pointer")
      .toBeGreaterThanOrEqual(43.5);
  } else {
    // A mouse keeps the compact layout.
    expect(rowHeight, "folder row height with a mouse").toBeLessThanOrEqual(33);
  }

  // The places scroll sideways and the list scrolls down, inside their own boxes.
  const placesOverflow = await place
    .locator("xpath=..")
    .evaluate((el) => getComputedStyle(el).overflowX);
  expect(placesOverflow, "places row overflow").toBe("auto");
  const listOverflow = await row
    .locator("xpath=..")
    .evaluate((el) => getComputedStyle(el).overflowY);
  expect(listOverflow, "folder list overflow").toBe("auto");
  const pageOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(pageOverflow, "page scrolls sideways").toBeLessThanOrEqual(0);
}

test("places and folder rows are 44px tap targets on a touch screen", async ({ browser }) => {
  const extra = join(env("CODEDEN_E2E_USER_HOME"), "touch-target-check");
  mkdirSync(extra, { recursive: true });
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  try {
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await check(page);
  } finally {
    await context.close();
    rmSync(extra, { recursive: true, force: true });
  }
});

test("a mouse keeps the compact folder rows", async ({ browser }) => {
  const extra = join(env("CODEDEN_E2E_USER_HOME"), "touch-target-check");
  mkdirSync(extra, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  try {
    await check(page);
  } finally {
    await context.close();
    rmSync(extra, { recursive: true, force: true });
  }
});
