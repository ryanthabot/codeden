import { describe, expect, it } from "vitest";
import { readOnlyCommandDenial } from "../src/policy/read-only";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * Issue #148: read-only gh verbs such as `gh auth status` (a group outside the list),
 * `gh run watch` and `gh release download` (verbs outside the common reading verbs) asked for
 * approval at Auto even though they change nothing on GitHub or in the login.
 */

const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
};

const action = (command: string) => {
  const risk = classifyCommand(command, posix);
  return risk.risky ? risk.action : null;
};

describe("gh verbs that only read (#148)", () => {
  it("does not ask at auto before reads outside the common verb list", () => {
    for (const cmd of [
      "gh auth status",
      "gh auth status --hostname github.com",
      // pflag reads a bool shorthand's value; an explicit false does not print the token.
      "gh auth status -t=false",
      "gh auth status --show-token=false",
      "gh run watch 12",
      "gh run watch 123 --exit-status",
      "gh run download 12",
      "gh release download v1",
      "gh release download v1 --pattern view",
    ]) {
      expect(action(cmd), cmd).toBeNull();
    }
  });

  it("still asks at auto before the gh writes", () => {
    for (const cmd of [
      "gh auth login",
      "gh auth logout",
      "gh auth token",
      // It prints the login's token, a secret, so it is not a plain read.
      "gh auth status --show-token",
      "gh auth status -t",
      // pflag accepts a bool shorthand's value: these still turn it on.
      "gh auth status -t=true",
      "gh auth status -t=1",
      "gh auth status -t=TRUE",
      "gh auth status --show-token=true",
      // pflag reads a cluster left to right: `-th host` is `-t -h host`, and `-ta=false`
      // gives the value to `a`, not to `t`.
      "gh auth status -th github.com",
      "gh auth status -ta",
      "gh auth status -tah github.com",
      "gh auth status -ta=false",
      "gh run cancel 12",
      "gh run rerun 12",
      "gh release create v1",
      "gh release delete v1",
      "gh release upload v1 dist/x.zip",
      "gh pr merge 12",
    ]) {
      expect(action(cmd), cmd).toBe("outside_worktree");
    }
  });

  it("reads a group named like an object property as a gh command", () => {
    // A plain object lookup would find Object.prototype's members here and throw.
    for (const cmd of ["gh constructor status", "gh __proto__ status"]) {
      expect(action(cmd), cmd).toBe("outside_worktree");
    }
  });

  it("lets a read-only session run the reads", () => {
    for (const cmd of ["gh auth status", "gh run watch 12", "gh release view v1"]) {
      expect(readOnlyCommandDenial(cmd), cmd).toBeUndefined();
    }
  });

  it("keeps the writes and local downloads out of a read-only session", () => {
    for (const cmd of [
      "gh auth login",
      "gh auth token",
      "gh auth status --show-token",
      "gh run cancel 12",
      "gh release create v1",
      // They only read GitHub, but they write the files they fetch.
      "gh run download 12",
      "gh release download v1",
    ]) {
      expect(readOnlyCommandDenial(cmd), cmd).toMatch(/read-only/);
    }
  });
});
