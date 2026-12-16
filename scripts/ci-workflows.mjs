import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A workflow's or shell script's command lines: continuations joined, blank and comment lines
 * dropped. A check for a step reads these, never the whole file: workflow comments explain the
 * steps and name the scripts they run, so matching the raw text stays green after the step is
 * deleted (#106).
 */
export function workflowCommands(text) {
  return text
    .replace(/\\\r?\n\s*/g, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

/** Whether a workflow really runs the packed CLI check, instead of only mentioning it. */
export function runsPackedCli(text) {
  return workflowCommands(text).includes("run: bash scripts/check-packed-cli.sh");
}

/**
 * `curl` piped into another command, e.g. `curl -sf URL | grep -q x`: quoted strings are
 * skipped, and `||`, `&&` and `;` end the curl command first. A reader that stops early
 * (`grep -q` after its match, `head`) closes the pipe while curl may still be writing, so curl
 * exits 23 and the step fails under `-eo pipefail` although the check passed (#539). Write the
 * response to a file and read the file.
 */
const CURL_PIPED = /\bcurl\b(?:"[^"]*"|'[^']*'|[^"'|;&\n]|&(?!&))*\|(?!\|)/;

/**
 * The lines of a workflow or shell script (continuations joined, comments dropped) where curl
 * is piped.
 */
export function curlPipes(text) {
  return workflowCommands(text).filter((line) => CURL_PIPED.test(line));
}

/**
 * The CI sources under repo the curl guard reads: its workflows and the shell scripts in
 * scripts/ (check-packed-cli.sh runs the packed CLI in CI). Both run as bash under
 * `-eo pipefail`, so a piped curl fails either the same way (#539).
 */
export function ciSources(repo) {
  const read = (dir, pattern) =>
    readdirSync(join(repo, dir), { recursive: true })
      .filter((name) => pattern.test(name))
      .map((name) => ({
        name: `${dir}/${name}`.replaceAll("\\", "/"),
        text: readFileSync(join(repo, dir, name), "utf8"),
      }));
  return [...read(".github/workflows", /\.ya?ml$/), ...read("scripts", /\.sh$/)];
}

/** The piped curl in named CI sources, as `name: line`: what the guard reports and fails on. */
export function pipedCurls(sources) {
  return sources.flatMap(({ name, text }) => curlPipes(text).map((line) => `${name}: ${line}`));
}
