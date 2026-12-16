/**
 * Command-line options of the session benchmark (`perf-bench.ts`), kept apart so they can be
 * tested without starting the benchmark.
 */

/** The words after `--name`, up to the next `--flag`. */
function optionWords(args: string[], name: string): string[] {
  const at = args.indexOf(`--${name}`);
  if (at === -1) return [];
  const words: string[] = [];
  for (const arg of args.slice(at + 1)) {
    if (arg.startsWith("--")) break;
    words.push(arg);
  }
  return words;
}

/**
 * The session counts from `--sessions`, sorted: `--sessions 5,15` or `--sessions 5 15`.
 * PowerShell passes an unquoted `5,15` as two words (`5` `15`), so both separators count.
 */
export function sessionCounts(args: string[], fallback = "5,15,30"): number[] {
  const words = optionWords(args, "sessions");
  return (words.length > 0 ? words.join(" ") : fallback)
    .split(/[\s,]+/)
    .map((n) => Number(n))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
}
