/**
 * A workflow's command lines: continuations joined, blank and comment lines dropped. A check
 * for a step reads these, never the whole file: workflow comments explain the steps and name
 * the scripts they run, so matching the raw text stays green after the step is deleted (#106).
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
