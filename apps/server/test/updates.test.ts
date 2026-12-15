import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopUpdateCommand, DesktopUpdateState, UpdateMode } from "@codeden/contracts";
import type { ResolvedCommand } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRollback,
  listInstalled,
  packageRoot,
  pruneInstalled,
  readPointer,
  writePointer,
} from "../src/services/updates/app-dir";
import { type DesktopUpdater, DesktopUpdateService } from "../src/services/updates/desktop";
import { installAppVersion } from "../src/services/updates/installer";
import { writeUpdateResult } from "../src/services/updates/last-result";
import { changelogSection, fetchReleaseNotes } from "../src/services/updates/registry";
import {
  FORK_UPDATE_MESSAGE,
  type SelfUpdateHost,
  UpdateService,
} from "../src/services/updates/service";

const REGISTRY = "http://registry.test";
const fakeNpm: ResolvedCommand = {
  kind: "node-script",
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-npm-codeden", "npm-cli.mjs"),
};

const tempHome = () => mkdtempSync(join(tmpdir(), "codeden-updates-"));

/** A registry answering `dist-tags` with `latest` (or failing when null). */
const registry = (latest: string | null) => {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(String(url));
    if (latest === null) throw new Error("getaddrinfo ENOTFOUND registry.test");
    return new Response(JSON.stringify({ latest }), { status: 200 });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
};

/** Lay out `<home>/app/<version>` like a finished install. */
function fakeInstall(home: string, version: string): void {
  const root = packageRoot(home, version);
  mkdirSync(join(root, "dist", "web"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "codeden", version }));
  for (const f of ["dist/cli.js", "dist/runner.js", "dist/web/index.html"]) {
    writeFileSync(join(root, f), "");
  }
}

const packagedHost = (restart?: SelfUpdateHost["restart"]): SelfUpdateHost => ({
  source: "packaged",
  restart,
  restartCommand: "npx codeden",
  launcherVersion: "0.1.0",
});

/** A scripted desktop main process for the "desktop path unchanged" check below. */
class FakeDesktop implements DesktopUpdater {
  current: DesktopUpdateState = {
    phase: "idle",
    current: "0.1.0",
    latest: null,
    checkedAt: null,
    percent: null,
    error: null,
    unsupported: null,
  };
  commands: DesktopUpdateCommand[] = [];
  private readonly listeners = new Set<(s: DesktopUpdateState) => void>();

  state() {
    return this.current;
  }
  onChange(listener: (s: DesktopUpdateState) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private set(patch: Partial<DesktopUpdateState>) {
    this.current = { ...this.current, ...patch };
    for (const l of this.listeners) l(this.current);
  }
  async run(command: DesktopUpdateCommand) {
    this.commands.push(command);
    if (command === "check") {
      this.set({
        phase: "available",
        latest: "0.2.0",
        checkedAt: new Date().toISOString(),
      });
    } else if (command === "download") {
      this.set({ phase: "downloaded", percent: 100 });
    }
  }
}

afterEach(() => {
  vi.useRealTimers();
  delete process.env.FAKE_NPM_FAIL;
  delete process.env.FAKE_NPM_REPORT;
});

describe("update check (FORK-ONLY #45: no npm in this fork)", () => {
  it("never asks the npm registry and never installs, whatever the mode", async () => {
    for (const mode of ["notify", "auto", "off"] as const satisfies UpdateMode[]) {
      const home = tempHome();
      const r = registry("9.9.9");
      let installs = 0;
      const s = new UpdateService({
        home,
        mode: () => mode,
        registry: REGISTRY,
        fetch: r.fetch,
        current: "0.1.0",
        host: packagedHost(),
        install: async ({ version }) => {
          installs++;
          fakeInstall(home, version);
        },
      });
      s.start();
      expect(await s.status({ refresh: true })).toMatchObject({
        current: "0.1.0",
        latest: null,
        updateAvailable: false,
        enabled: false,
        mode,
        source: "packaged",
        state: "idle",
        error: null,
        command: FORK_UPDATE_MESSAGE,
      });
      s.stop();
      expect(r.calls).toEqual([]);
      expect(installs).toBe(0);
      expect(readPointer(home)).toBeNull();
      expect(listInstalled(home)).toEqual([]);
    }
  });

  it("leaves the desktop path unchanged: check on start, download in auto mode", async () => {
    // Notify: checks on start and offers the newer (fork) release.
    const notifyDesktop = new FakeDesktop();
    const notify = new DesktopUpdateService({
      desktop: notifyDesktop,
      mode: () => "notify",
      current: "0.1.0",
    });
    notify.start();
    await vi.waitFor(() => expect(notifyDesktop.commands).toEqual(["check"]));
    notify.stop();
    expect(notify.snapshot()).toMatchObject({
      source: "desktop",
      latest: "0.2.0",
      updateAvailable: true,
      state: "idle",
    });

    // Auto: downloads in the background and waits for a restart, as before.
    const autoDesktop = new FakeDesktop();
    const auto = new DesktopUpdateService({
      desktop: autoDesktop,
      mode: () => "auto",
      current: "0.1.0",
    });
    auto.start();
    await vi.waitFor(() => expect(autoDesktop.commands).toEqual(["check", "download"]));
    auto.stop();
    expect(auto.snapshot()).toMatchObject({ state: "installed", target: "0.2.0" });
  });
});

describe("one-click self-update (FORK-ONLY #45: npm install refused)", () => {
  it("refuses to install for any host instead of fetching the official package", () => {
    const home = tempHome();
    let installs = 0;
    const s = new UpdateService({
      home,
      mode: () => "notify",
      registry: REGISTRY,
      current: "0.1.0",
      host: packagedHost(() => {}),
      install: async () => {
        installs++;
      },
    });
    expect(() => s.install({ version: "0.2.0" })).toThrow(/npm updates are disabled in this fork/);
    expect(() => s.install()).toThrow(/GitHub Releases/);
    const dev = new UpdateService({ home, mode: () => "notify", registry: REGISTRY });
    expect(() => dev.install({ version: "0.2.0" })).toThrow(/disabled in this fork/);
    expect(installs).toBe(0);
    expect(readPointer(home)).toBeNull();
    expect(s.snapshot().state).toBe("idle");
  });

  it("still restarts into a version already installed under <home>/app", async () => {
    const home = tempHome();
    fakeInstall(home, "0.2.0");
    writePointer(home, "0.2.0", "0.1.0");
    const restarts: Array<string | null> = [];
    const s = new UpdateService({
      home,
      mode: () => "notify",
      registry: REGISTRY,
      current: "0.1.0",
      host: packagedHost(({ version }) => restarts.push(version)),
    });
    expect(s.snapshot()).toMatchObject({
      state: "installed",
      target: "0.2.0",
      canRestart: true,
      canRollback: true,
    });
    expect(s.snapshot().installed).toEqual([{ version: "0.2.0", current: true, valid: true }]);
    s.restartNow();
    await vi.waitFor(() => expect(restarts).toEqual(["0.2.0"]));
    expect(s.snapshot()).toMatchObject({ state: "restarting", target: "0.2.0" });
  });

  it("shows a failed hand-over recorded by the CLI once", () => {
    const home = tempHome();
    writeUpdateResult(home, { from: "0.1.0", to: "0.2.0", ok: false, error: "exited with 1" });
    const s = new UpdateService({ home, mode: () => "notify", registry: REGISTRY });
    expect(s.snapshot()).toMatchObject({ state: "failed", installError: "exited with 1" });
    const again = new UpdateService({ home, mode: () => "notify", registry: REGISTRY });
    expect(again.snapshot().state).toBe("idle");
  });

  it("rolls back to the previous version, or to the launched copy", async () => {
    const home = tempHome();
    fakeInstall(home, "0.2.0");
    fakeInstall(home, "0.3.0");
    writePointer(home, "0.3.0", "0.2.0");
    const restarts: Array<string | null> = [];
    const s = new UpdateService({
      home,
      mode: () => "notify",
      registry: REGISTRY,
      current: "0.3.0",
      host: packagedHost(({ version }) => restarts.push(version)),
    });
    expect(s.snapshot()).toMatchObject({ rollbackTo: "0.2.0", canRollback: true });
    s.rollback();
    await vi.waitFor(() => expect(restarts).toEqual(["0.2.0"]));
    expect(readPointer(home)).toMatchObject({ version: "0.2.0", previous: "0.3.0" });

    writePointer(home, "0.2.0", "0.1.0");
    expect(applyRollback(home, "0.1.0")).toEqual({ next: "0.1.0", pinned: false });
    expect(readPointer(home)).toBeNull();
    expect(applyRollback(home, "0.1.0")).toBeNull();
  });
});

// FORK-ONLY (#45): `installAppVersion` is retained unchanged for an upstream sync and
// tested here with a fake npm (no network); the app entry points above never call it
// in this fork, and the prune/pointer helpers still serve rollback and restart.
describe("side-by-side installs", () => {
  it("installs with npm into a staging folder, checks the CLI and moves it into place", async () => {
    const home = tempHome();
    const progress: string[] = [];
    await installAppVersion({
      home,
      version: "0.2.0",
      registry: REGISTRY,
      npm: fakeNpm,
      onProgress: (l) => progress.push(l),
    });
    expect(existsSync(join(packageRoot(home, "0.2.0"), "dist", "cli.js"))).toBe(true);
    const calls = readFileSync(join(home, "app", "calls.log"), "utf8")
      .trim()
      .split("\n");
    expect(calls).toHaveLength(1);
    const args = JSON.parse(calls[0] ?? "[]") as string[];
    expect(args).toEqual(
      expect.arrayContaining(["install", "codeden@0.2.0", "--omit=dev", "--no-audit", "--no-fund"]),
    );
    expect(args.slice(-2)).toEqual(["--registry", REGISTRY]);
    expect(progress).toContain("Installed codeden@0.2.0");
    // Already installed: npm is not run again.
    await installAppVersion({ home, version: "0.2.0", npm: fakeNpm });
    expect(
      readFileSync(join(home, "app", "calls.log"), "utf8")
        .trim()
        .split("\n"),
    ).toHaveLength(1);
    expect(listInstalled(home).map((v) => v.version)).toEqual(["0.2.0"]);
  });

  it("forwards only allowlisted parent npm configuration to the installer", async () => {
    const home = tempHome();
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_/i.test(key)) vi.stubEnv(key, undefined);
    }
    vi.stubEnv("npm_config_allow_scripts", "parent-allow-scripts");
    vi.stubEnv("npm_config_cert", "parent-client-cert");
    vi.stubEnv("npm_config_key", "parent-client-key");
    vi.stubEnv("NPM_CONFIG_USERCONFIG", "parent-user-config");
    vi.stubEnv("Npm_Config_Registry", "https://mirror.example/");
    try {
      await installAppVersion({ home, version: "0.2.0", npm: fakeNpm });
      expect(JSON.parse(readFileSync(join(home, "app", "npm-env.json"), "utf8"))).toEqual([
        "NPM_CONFIG_USERCONFIG",
        "Npm_Config_Registry",
        "npm_config_global",
        "npm_config_location",
        "npm_config_progress",
        "npm_config_update_notifier",
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never passes npm_config_allow_scripts from the parent to the installer's npm", async () => {
    const home = tempHome();
    vi.stubEnv("npm_config_allow_scripts", "parent-allow-scripts");
    try {
      await installAppVersion({ home, version: "0.2.0", npm: fakeNpm });
      const keys = JSON.parse(readFileSync(join(home, "app", "npm-env.json"), "utf8")) as string[];
      expect(keys.map((key) => key.toLowerCase())).not.toContain("npm_config_allow_scripts");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes the parent's npm registry, proxy, CA and userconfig settings to the installer's npm", async () => {
    const home = tempHome();
    for (const key of Object.keys(process.env)) {
      if (/^npm_config_/i.test(key)) vi.stubEnv(key, undefined);
    }
    const settings = {
      Npm_Config_Registry: "https://mirror.example/",
      "npm_config_@test-scope:registry": "https://scope.example/",
      npm_config_proxy: "http://proxy.example/",
      npm_config_https_proxy: "http://proxy.example/",
      "npm_config_https-proxy": "http://proxy.example/",
      npm_config_ca: "parent-ca",
      npm_config_cafile: join(home, "ca.pem"),
      "npm_config_strict-ssl": "true",
      NPM_CONFIG_USERCONFIG: join(home, ".npmrc"),
    };
    for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
    try {
      await installAppVersion({ home, version: "0.2.0", npm: fakeNpm });
      const keys = JSON.parse(readFileSync(join(home, "app", "npm-env.json"), "utf8")) as string[];
      for (const key of Object.keys(settings)) expect(keys).toContain(key);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects an install whose CLI reports another version and leaves nothing behind", async () => {
    const home = tempHome();
    process.env.FAKE_NPM_REPORT = "0.1.0";
    await expect(installAppVersion({ home, version: "0.2.0", npm: fakeNpm })).rejects.toThrow(
      /reports "0.1.0" instead of 0.2.0/,
    );
    process.env.FAKE_NPM_FAIL = "1";
    await expect(installAppVersion({ home, version: "0.2.1", npm: fakeNpm })).rejects.toThrow(
      /E404/,
    );
    expect(listInstalled(home)).toEqual([]);
    await expect(installAppVersion({ home, version: "../x", npm: fakeNpm })).rejects.toThrow(
      /not a version/,
    );
  });

  it("prunes to the pinned and previous versions plus the running one", () => {
    const home = tempHome();
    for (const v of ["0.1.0", "0.2.0", "0.3.0", "0.4.0"]) fakeInstall(home, v);
    mkdirSync(join(home, "app", ".staging-0.5.0-999999999"));
    writePointer(home, "0.4.0", "0.3.0");
    expect(pruneInstalled(home, ["0.2.0"])).toEqual(["0.1.0"]);
    expect(listInstalled(home).map((v) => v.version)).toEqual(["0.4.0", "0.3.0", "0.2.0"]);
    expect(existsSync(join(home, "app", ".staging-0.5.0-999999999"))).toBe(false);
    expect(listInstalled(home)[0]).toEqual({ version: "0.4.0", current: true, valid: true });
  });
});

describe("release notes", () => {
  const changelog =
    "# Changelog\n\n## [0.2.0] - 2026-11-20\n\n### Added\n\n- Self-update\n\n## [0.1.0]\n\n- First\n";

  it("extracts a changelog section", () => {
    expect(changelogSection(changelog, "0.2.0")).toBe("### Added\n\n- Self-update");
    expect(changelogSection(changelog, "0.1.0")).toBe("- First");
    expect(changelogSection(changelog, "0.3.0")).toBeNull();
  });

  it("prefers the release body, then the changelog, then just a link", async () => {
    const fetchWith = (release: unknown, text = changelog) =>
      (async (url: string) =>
        String(url).includes("CHANGELOG")
          ? new Response(text)
          : release === null
            ? new Response("not found", { status: 404 })
            : new Response(JSON.stringify(release))) as unknown as typeof fetch;
    const sources = {
      releaseApi: "http://gh.test/v{version}",
      changelog: "http://gh.test/CHANGELOG.md",
    };
    expect(
      await fetchReleaseNotes("0.2.0", sources, fetchWith({ body: "Notes", html_url: "http://r" })),
    ).toEqual({ version: "0.2.0", body: "Notes", url: "http://r" });
    expect((await fetchReleaseNotes("0.2.0", sources, fetchWith(null))).body).toContain(
      "Self-update",
    );
    const none = await fetchReleaseNotes("0.9.0", sources, fetchWith(null));
    expect(none.body).toBeNull();
    expect(none.url).toContain("/releases/tag/v0.9.0");
  });
});
