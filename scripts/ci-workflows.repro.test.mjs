import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ciSources, pipedCurls, runsPackedCli } from "./ci-workflows.mjs";

// Regressions for the CI guards. #106: the packed CLI guard must require the step that runs the
// script, not the script's name anywhere in the workflow - both workflows also name it in
// comments. #176: the curl guard must read the shell scripts CI runs, not only the workflows.
const WORKFLOWS = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const ROOT = fileURLToPath(new URL("..", import.meta.url));

function withoutRunStep(name) {
  return readFileSync(join(WORKFLOWS, name), "utf8")
    .split(/\r?\n/)
    .filter((line) => !/^\s*run: bash scripts\/check-packed-cli\.sh\s*$/.test(line))
    .join("\n");
}

describe("packed CLI guard (#106)", () => {
  it.each(["ci.yml", "upstream-sync.yml"])(
    "%s: the guard fails when the run step is removed",
    (name) => {
      expect(
        runsPackedCli(withoutRunStep(name)),
        `${name}: the step is gone but the guard still passes`,
      ).toBe(false);
    },
  );
});

// check-packed-cli.sh runs in CI and reads the live server with curl. It writes each response to
// a file today (#539), but the guard only read .github/workflows, so a `curl | grep -q` there
// would have passed unnoticed.
describe("curl guard covers the CI scripts (#176)", () => {
  it("reads scripts/check-packed-cli.sh, so its piped curl would fail the guard", () => {
    const script = "scripts/check-packed-cli.sh";
    const piped = 'curl -sf http://127.0.0.1:4791/ | grep -q "<title>CodeDen"';
    const regressed = ciSources(ROOT).map((source) =>
      source.name === script ? { ...source, text: `${source.text}\n${piped}\n` } : source,
    );
    expect(pipedCurls(regressed), "a piped curl in the script passes the guard").toContain(
      `${script}: ${piped}`,
    );
  });
});
