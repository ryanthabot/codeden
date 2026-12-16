import { compareVersions, isNewerVersion } from "@codeden/contracts";
import { describe, expect, it } from "vitest";

type VersionHelpers = {
  DEFAULT_BUILD_SUFFIX: string;
  buildVersion: (base: string, suffix?: string) => string;
};

/** `scripts/version.mjs`, the version the packaging script writes into the app. */
async function versionHelpers(): Promise<VersionHelpers> {
  // A non-literal specifier: the helper is plain JavaScript without type declarations.
  const file = "../scripts/version.mjs";
  return (await import(/* @vite-ignore */ file)) as VersionHelpers;
}

/** Where the official CodeDen builds are published. */
const OFFICIAL = { owner: "leonvanzyl", repo: "codeden" };
/** Where this build's releases go (this repository's origin). */
const OURS = { owner: "ryanthabot", repo: "codeden" };

type PublishTarget = {
  provider: string;
  owner?: string;
  repo?: string;
  url?: string;
};

/** The publish targets electron-builder writes into the built app's app-update.yml. */
async function publishTargets(): Promise<PublishTarget[]> {
  // A non-literal specifier: the config is plain JavaScript without type declarations.
  const file = "../electron-builder.config.mjs";
  const config = (await import(/* @vite-ignore */ file)).default as {
    publish?: PublishTarget[];
  };
  return config.publish ?? [];
}

describe("desktop update feed", () => {
  it("checks our releases (or a local folder), never the official CodeDen feed", async () => {
    const targets = await publishTargets();
    expect(targets.length).toBeGreaterThan(0);
    const official = targets.find((t) => t.owner === OFFICIAL.owner && t.repo === OFFICIAL.repo);
    // The official feed carries the official builds: an update from it would replace this one.
    expect(official, "the built updater checks the official CodeDen feed").toBeUndefined();
    const ours = targets.some(
      (t) => (t.owner === OURS.owner && t.repo === OURS.repo) || t.provider === "generic",
    );
    expect(ours, "the built updater has no feed of our own").toBe(true);
  });
});

describe("fork build versions", () => {
  it("marks builds clearly and the updater orders them correctly", async () => {
    const { buildVersion, DEFAULT_BUILD_SUFFIX } = await versionHelpers();
    expect(DEFAULT_BUILD_SUFFIX).toBe("mine.1");
    expect(buildVersion("0.13.2")).toBe("0.13.2-mine.1");
    expect(buildVersion("0.13.2", "mine.2")).toBe("0.13.2-mine.2");
    expect(buildVersion("0.13.2", "-mine.3")).toBe("0.13.2-mine.3");
    expect(buildVersion("0.13.2", "")).toBe("0.13.2");
    expect(compareVersions("0.13.2-mine.2", "0.13.2-mine.1")).toBeGreaterThan(0);
    expect(compareVersions("0.13.2-mine.10", "0.13.2-mine.9")).toBeGreaterThan(0);
    expect(compareVersions("0.13.3-mine.1", "0.13.2-mine.9")).toBeGreaterThan(0);
    // The official release is newer than a mine build of the same base: a tested way back.
    expect(isNewerVersion("0.13.2", "0.13.2-mine.1")).toBe(true);
    expect(isNewerVersion("0.13.2-mine.1", "0.13.2")).toBe(false);
  });
});
