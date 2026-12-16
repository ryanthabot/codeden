/**
 * FORK-ONLY (#45): self-update is disabled in this fork. Against a local fake registry
 * serving the current build relabelled as a newer version, the server's update service
 * and `codeden update` must never ask the registry, never run an npm install and never
 * point `current.json` at the "new" version. The launcher fallback for a broken pinned
 * version (already installed under `<home>/app`) still works.
 *
 * Needs `apps/cli/dist` (`pnpm build`); skipped without it unless CODEDEN_REQUIRE_CLI_DIST=1.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FORK_UPDATE_MESSAGE,
  listInstalled,
  readPointer,
  UpdateService,
  writePointer,
} from "@codeden/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI_ROOT, type FakeRegistry, packCli, startFakeRegistry } from "./support/fake-registry";
import { installPublishedCopy } from "./support/published-install";

const NEXT = "99.0.0-test";
const built = existsSync(join(CLI_ROOT, "dist", "cli.js"));
if (!built && process.env.CODEDEN_REQUIRE_CLI_DIST === "1") {
  throw new Error("apps/cli/dist is missing: run `pnpm build` first");
}

describe.skipIf(!built)("self-update with a fake registry (§16)", () => {
  let registry: FakeRegistry;
  let base: string;
  let home: string;
  let entry: string;
  let current: string;
  const savedNpmConfig: NodeJS.ProcessEnv = {};
  const savedHomeEnv: NodeJS.ProcessEnv = {};

  const run = (args: string[], env: Record<string, string> = {}) =>
    execFileSync(process.execPath, [entry, ...args, "--home", home], {
      env: { ...process.env, CODEDEN_HOME: "", ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  beforeAll(async () => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "codeden-self-update-")));
    const npmUserConfig = join(base, ".npmrc");
    writeFileSync(npmUserConfig, "");
    // pnpm exports the user's npm config as npm_config_*; keep it out of the real npm install.
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase().startsWith("npm_config_")) {
        savedNpmConfig[key] = process.env[key];
        delete process.env[key];
      }
    }
    process.env.NPM_CONFIG_USERCONFIG = npmUserConfig;
    for (const key of ["HOME", "USERPROFILE"]) {
      savedHomeEnv[key] = process.env[key];
      process.env[key] = base;
    }
    home = join(base, "home");
    // Linked runtime deps in <base>/node_modules also serve the version installed under <base>/home.
    entry = installPublishedCopy(base, { linkDeps: true });
    current = run(["--version"]);
    registry = await startFakeRegistry();
    registry.publish(NEXT, packCli({ version: NEXT, stripDependencies: true }));
    // A leaked dry-run setting would make npm skip installing the update.
    process.env.npm_config_dry_run = "true";
  }, 120_000);

  afterAll(async () => {
    for (const [key, value] of Object.entries(savedHomeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete process.env.NPM_CONFIG_USERCONFIG;
    for (const key of Object.keys(process.env)) {
      if (key.toLowerCase().startsWith("npm_config_")) delete process.env[key];
    }
    Object.assign(process.env, savedNpmConfig);
    await registry?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });

  it("never asks the fake registry, never installs, and `codeden update` refuses", async () => {
    const restarts: Array<string | null> = [];
    let installs = 0;
    const updates = new UpdateService({
      home,
      mode: () => "auto",
      registry: registry.url,
      current,
      host: {
        source: "packaged",
        restartCommand: "codeden",
        launcherVersion: current,
        restart: ({ version }) => restarts.push(version),
      },
      install: async () => {
        installs++;
      },
    });
    const checked = await updates.status({ refresh: true });
    expect(checked).toMatchObject({
      current,
      latest: null,
      updateAvailable: false,
      enabled: false,
      error: null,
      command: FORK_UPDATE_MESSAGE,
    });
    expect(() => updates.install()).toThrow(/npm updates are disabled in this fork/);
    updates.start();
    updates.stop();
    expect(installs).toBe(0);
    expect(restarts).toEqual([]);
    expect(readPointer(home)).toBeNull();
    expect(listInstalled(home)).toEqual([]);
    expect(registry.requests).not.toContain("GET /-/package/codeden/dist-tags");

    // The CLI's own update command (no server running) refuses before any registry
    // ask, even with the registry pointed at the fake one.
    const cli = spawnSync(process.execPath, [entry, "update", "--home", home], {
      env: { ...process.env, CODEDEN_HOME: "", CODEDEN_UPDATE_REGISTRY: registry.url },
      encoding: "utf8",
    });
    expect(cli.status).toBe(1);
    expect(`${cli.stdout}${cli.stderr}`).toContain("npm updates are disabled in this fork");
    expect(installs).toBe(0);
    expect(readPointer(home)).toBeNull();
    expect(registry.requests).not.toContain("GET /-/package/codeden/dist-tags");
    expect(registry.requests.filter((r) => r.includes("/codeden"))).toEqual([]);
  }, 300_000);

  it("falls back to the launched copy when a pinned, already-installed version is broken", () => {
    // Laid out by hand (no npm install): the launcher still serves versions already
    // installed under `<home>/app`, and refuses a broken pin.
    const pkg = join(home, "app", NEXT, "node_modules", "codeden", "package.json");
    mkdirSync(join(home, "app", NEXT, "node_modules", "codeden"), { recursive: true });
    writeFileSync(pkg, JSON.stringify({ name: "codeden", version: "0.0.1" }));
    writePointer(home, NEXT, current);
    const out = execFileSync(process.execPath, [entry, "--version", "--home", home], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out.trim()).toBe(current);
  });
});
