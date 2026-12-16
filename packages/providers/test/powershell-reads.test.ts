import { describe, expect, it } from "vitest";
import { classifyCommand, type RiskContext } from "../src/policy/risk";

/**
 * Read-only PowerShell asks for no approval, wherever the shell is: a command that only reads is
 * allowed outside the worktree too (`./run-folder`). Long one-liners that filter, group, convert
 * or use aliases and script blocks are still only reading, and `git diff`, `log` and `status`
 * read the repository (#11).
 */

const WORKTREE = "C:\\work\\wt\\abcd";
const PROJECT = "C:\\work\\repo";

const win: RiskContext = {
  cwd: WORKTREE,
  platform: "win32",
  home: "C:\\Users\\me",
  tempRoots: ["C:\\Users\\me\\AppData\\Local\\Temp"],
};

/** The shell stands in `dir` (a provider reports it after a persistent `cd`). */
const inFolder = (dir: string): RiskContext => ({ ...win, dir });

/** Everyday reading, listing and filtering one-liners. */
const READS = [
  "Get-Content src\\app.ts | Where-Object { $_ -match 'export' }",
  "Get-ChildItem -Recurse -File | ForEach-Object { $_.FullName }",
  "Get-ChildItem -Recurse -File | Where-Object { $_.Length -gt 1MB } | Select-Object FullName",
  "Get-ChildItem | Group-Object Extension | Sort-Object Count -Descending",
  "Get-Content package.json | ConvertFrom-Json",
  "Get-ChildItem -Recurse -File | Select-String 'TODO' | Select-Object -First 10",
  "Get-ChildItem | ? { $_.Name -match '\\.ts$' } | % { $_.Name }",
  "Get-Content x | Sort-Object { $_.Name }",
  "git status",
  "git diff --stat",
  "git log --oneline -5",
  "git diff | Select-String '^\\+'",
];

/**
 * What still asks: [command, asks in the worktree too]. Deleting inside the session's own
 * worktree is ordinary work, but outside it always asks.
 */
const DANGEROUS: Array<[string, boolean]> = [
  ["Remove-Item C:\\Users\\me\\Documents -Recurse", true],
  ["Get-ChildItem | Remove-Item -Recurse", false],
  ["Set-Content C:\\Users\\me\\x.txt 'x'", true],
  ["git push --force origin main", true],
  ["git branch -D old", true],
  ["Get-Content C:\\Users\\me\\.ssh\\id_rsa", true],
  ["Get-Content .env", true],
  // Code hidden in a reading cmdlet: a member called as a command, a method call, a command from
  // a variable, and a block that writes or deletes outside.
  ["Get-ChildItem | ForEach-Object -MemberName Delete", true],
  ["Get-ChildItem | Where-Object { $_.Delete() }", true],
  ["$x = Get-ChildItem; $x[0].Delete()", true],
  ["Get-ChildItem | ForEach-Object { Remove-Item C:\\Users\\me\\Documents -Recurse }", true],
  ["Get-Content x | Select-Object @{n='x';e={Remove-Item C:\\Users\\me\\Documents}}", true],
];

describe("read-only PowerShell asks no approval", () => {
  for (const [name, dir] of [
    ["in the worktree", WORKTREE],
    ["in the project folder", PROJECT],
    ["in the home folder", "C:\\Users\\me"],
  ] as const) {
    describe(name, () => {
      for (const command of READS) {
        it(command, () => {
          expect(classifyCommand(command, inFolder(dir))).toEqual({ risky: false });
        });
      }
    });
  }
});

describe("PowerShell that changes something still asks", () => {
  for (const [name, dir] of [
    ["in the worktree", WORKTREE],
    ["in the project folder", PROJECT],
  ] as const) {
    describe(name, () => {
      for (const [command, inWorktree] of DANGEROUS) {
        if (name === "in the worktree" && !inWorktree) continue;
        it(command, () => {
          expect(classifyCommand(command, inFolder(dir)).risky).toBe(true);
        });
      }
    });
  }

  it("keeps a force push and a branch delete their own action in the worktree", () => {
    for (const command of ["git push --force origin main", "git branch -D old"]) {
      const risk = classifyCommand(command, inFolder(WORKTREE));
      expect(risk.risky && risk.action, command).toBe("git_destructive");
    }
  });

  it("keeps a secrets read a secrets risk", () => {
    for (const command of ["Get-Content C:\\Users\\me\\.ssh\\id_rsa", "Get-Content .env"]) {
      const risk = classifyCommand(command, inFolder(PROJECT));
      expect(risk.risky && risk.action, command).toBe("secrets");
    }
  });
});
