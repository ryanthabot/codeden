import { describe, expect, it } from "vitest";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * Issue #185: `gh release download` and `gh run download` write local files, but the gh branch
 * only consults `ghChange`. Since #157 counts the downloads as reads, their `--dir`/`-D` and
 * `-O/--output` targets were never judged as writes, so a download outside the worktree ran at
 * Auto without an ask.
 */

const posix: RiskContext = {
  cwd: "/work/repo",
  platform: "linux",
  home: "/home/me",
  tempRoots: ["/tmp"],
};

const win: RiskContext = {
  cwd: "C:\\work\\repo",
  platform: "win32",
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
};

const action = (command: string, ctx: RiskContext = posix) => {
  const risk = classifyCommand(command, ctx);
  return risk.risky ? risk.action : null;
};

describe("gh downloads judge where they write (#185)", () => {
  it("asks when --dir points outside the worktree", () => {
    for (const cmd of [
      "gh release download v1 --dir /home/me/.ssh",
      "gh release download v1 --dir ~/.ssh",
      "gh release download v1 -D /work/outside",
      "gh release download v1 -D/work/outside",
      "gh release download v1 --dir=/work/outside",
      "gh run download 12 --dir /work/outside",
      "gh run download 12 -D /home/me/.ssh",
      "gh run download 12 -D/home/me/.ssh",
    ]) {
      expect(action(cmd), cmd).toBe("outside_worktree");
    }
  });

  it("asks when -O/--output points outside the worktree", () => {
    for (const cmd of [
      "gh release download v1 -O /work/outside/x.zip",
      "gh release download v1 -O/work/outside/x.zip",
      "gh release download v1 --output /work/outside/x.zip",
      "gh release download v1 --output=/work/outside/x.zip",
    ]) {
      expect(action(cmd), cmd).toBe("outside_worktree");
    }
  });

  it("judges the folder it downloads into by default", () => {
    expect(action("cd /work/outside && gh release download v1")).toBe("outside_worktree");
    expect(action("cd /work/outside && gh run download 12")).toBe("outside_worktree");
    expect(action("cd /tmp/scratch && gh release download v1")).toBeNull();
    expect(action("cd dist && gh release download v1")).toBeNull();
  });

  it("keeps downloads into the worktree or temp free", () => {
    for (const cmd of [
      "gh release download v1",
      "gh release download v1 --dir ./dist",
      "gh release download v1 -D dist",
      "gh release download v1 -O dist/x.zip",
      "gh release download v1 --pattern '*.zip' --dir dist",
      "gh -R o/r release download v1 --dir dist",
      "gh run download 12",
      "gh run download 12 --dir ./artifacts",
      "gh run download 12 -D /tmp/artifacts",
    ]) {
      expect(action(cmd), cmd).toBeNull();
    }
  });

  it("writes nothing for standard output or a discarded stream", () => {
    for (const cmd of [
      "gh release download v1 -O -",
      "gh release download v1 --output=-",
      "gh release download v1 -O /dev/null",
    ]) {
      expect(action(cmd), cmd).toBeNull();
    }
  });

  it("asks before writing a secrets file or CodeDen's home", () => {
    expect(action("gh release download v1 -O /home/me/.env")).toBe("outside_worktree");
    expect(
      action("gh release download v1 --dir /home/me/.codeden", {
        ...posix,
        codedenHome: "/home/me/.codeden",
      }),
    ).toBe("secrets");
    // Writing a secrets file inside the worktree is not reading it.
    expect(action("gh release download v1 -O .env")).toBeNull();
    expect(action("gh release download v1 --output=.env")).toBeNull();
    expect(action("gh release download v1 --dir=.env")).toBeNull();
  });

  it("asks when the target is only known when the command runs", () => {
    expect(action('gh release download v1 --dir "$OUT"')).toBe("outside_worktree");
    expect(action('gh run download 12 -D "$OUT"')).toBe("outside_worktree");
    // A variable the command line sets is followed to its value.
    expect(action('OUT=/tmp/assets && gh release download v1 --dir "$OUT"')).toBeNull();
  });

  it("applies the path rules on Windows too", () => {
    expect(action("gh release download v1 --dir C:\\Users\\me\\outside", win)).toBe(
      "outside_worktree",
    );
    expect(
      action("gh release download v1 -D C:\\Users\\me\\AppData\\Local\\Temp\\x", win),
    ).toBeNull();
  });

  it("leaves the operands of other gh commands alone", () => {
    for (const cmd of ["gh release view v1", "gh pr list --dir /work/outside", "gh run view 12"]) {
      expect(action(cmd), cmd).toBeNull();
    }
  });
});
