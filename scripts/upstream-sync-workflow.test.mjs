import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * The upstream sync workflow promises that a held sync is never only on the run page: the
 * factory works from issues, so every hold must reach the one held sync issue. This test
 * follows a hold through the workflow's own jobs - the exit code decides the step's outcome,
 * the outputs the hold wrote feed the jobs' `needs` context, and the held report job and step
 * must both run - evaluated with GitHub Actions' expression rules.
 */

const WORKFLOW = fileURLToPath(new URL("../.github/workflows/upstream-sync.yml", import.meta.url));

/** The workflow's jobs, parsed. */
function jobs() {
  return parse(readFileSync(WORKFLOW, "utf8")).jobs;
}

/** The step named `name` in `job`. */
function step(job, name) {
  const found = (job.steps ?? []).find((step) => step.name === name);
  if (!found) throw new Error(`no step named ${name}`);
  return found;
}

/** The places the merge step holds instead of merging, each by the line that decides it. */
const HOLDS = [
  ["our main", "git rev-parse origin/main"],
  ["the pull request head", 'gh pr view "$PR" --json headRefOid'],
];

/**
 * The hold branches of the merge step: for each, the exit code it ends with and the step
 * outputs it wrote before exiting. The exit code decides the step's outcome; the outputs are
 * what the report job's `needs` context can see.
 */
function holds(land) {
  return HOLDS.map(([name, marker]) => {
    const at = land.run.indexOf(marker);
    if (at === -1) throw new Error(`no hold for ${name}`);
    const branch = land.run.slice(at);
    const exit = branch.match(/\bexit (\d+)/);
    if (!exit) throw new Error(`the hold for ${name} has no exit`);
    const outputs = Object.fromEntries(
      [
        ...branch
          .slice(0, exit.index)
          .matchAll(/echo "([A-Za-z_][\w-]*)=([^"]*)" >> "\$GITHUB_OUTPUT"/g),
      ].map(([, key, value]) => [key, value]),
    );
    return { name, exitCode: Number(exit[1]), outputs };
  });
}

/**
 * A small GitHub Actions expression evaluator for the workflow's `if:` lines: the status
 * functions, string literals, `needs.<job>.result`, `needs.<job>.outputs.<name>`, `==`, `!=`,
 * `&&`, `||`, `!` and parentheses.
 */
function evaluate(expression, context) {
  const tokens =
    expression.match(/'[^']*'|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*|==|!=|&&|\|\||!|\(|\)/g) ?? [];
  let at = 0;

  function primary() {
    const token = tokens[at++];
    if (token === undefined) throw new Error(`unexpected end of: ${expression}`);
    if (token === "(") {
      const value = or();
      if (tokens[at++] !== ")") throw new Error(`missing ) in: ${expression}`);
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token.endsWith("()")) {
      const status = {
        failure: () => context.failed,
        success: () => !context.failed,
        always: () => true,
        cancelled: () => false,
      }[token.slice(0, -2)];
      if (!status) throw new Error(`unsupported function ${token}`);
      return status();
    }
    return context.value(token);
  }

  function comparison() {
    const left = primary();
    const op = tokens[at];
    if (op !== "==" && op !== "!=") return left;
    at++;
    const right = primary();
    return op === "==" ? left === right : left !== right;
  }

  function not() {
    if (tokens[at] !== "!") return comparison();
    at++;
    return !not();
  }

  function and() {
    let value = not();
    while (tokens[at] === "&&") {
      at++;
      const right = not();
      value = value && right;
    }
    return value;
  }

  function or() {
    let value = and();
    while (tokens[at] === "||") {
      at++;
      const right = and();
      value = value || right;
    }
    return value;
  }

  const value = or();
  if (at !== tokens.length) throw new Error(`could not parse all of: ${expression}`);
  return value;
}

/**
 * The world a hold happens in: the sync was ready to land (the checks passed) and the merge
 * step held, so only that step's outcome and outputs differ from a successful run. Inside the
 * report job no earlier step ran, so `failure()` there is false even when the merge job failed.
 */
function scenario(hold) {
  const mergeFailed = hold.exitCode !== 0;
  const mergeOutputs = { landed: "", held: "", ...hold.outputs };
  const needs = {
    check: { result: "success", outputs: { status: "merged" } },
    merge: { result: mergeFailed ? "failure" : "success", outputs: mergeOutputs },
  };
  return {
    failed: false,
    value(path) {
      const [root, id, kind, name] = path.split(".");
      if (root !== "needs") throw new Error(`unsupported value ${path}`);
      if (kind === "result") return needs[id]?.result ?? "";
      if (kind === "outputs") return needs[id]?.outputs?.[name] ?? "";
      throw new Error(`unsupported value ${path}`);
    },
  };
}

describe("the upstream sync workflow", () => {
  const { merge, report } = jobs();
  const land = step(merge, "Merge the pull request (merge commit only)");
  const held = step(report, "Report the held sync");

  it.each(holds(land))("reports the hold when $name moved, not only on the run page", (hold) => {
    const world = scenario(hold);
    const why = `hold exit ${hold.exitCode}, outputs ${JSON.stringify(hold.outputs)}`;
    expect(evaluate(report.if, world), `the report job: ${why}`).toBe(true);
    expect(evaluate(held.if, world), `the report step: ${why}`).toBe(true);
  });

  it("does not report a hold when the sync merged", () => {
    const world = scenario({ name: "merged", exitCode: 0, outputs: { landed: "true" } });
    // The report job runs to clear the issue, but it must not report a new hold.
    expect(evaluate(report.if, world)).toBe(true);
    expect(evaluate(held.if, world)).toBe(false);
  });
});
