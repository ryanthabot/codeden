import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runsPackedCli } from "./ci-workflows.mjs";

// Regression for #106: the packed CLI guard must require the step that runs the script, not
// the script's name anywhere in the workflow - both workflows also name it in comments.
const WORKFLOWS = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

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
