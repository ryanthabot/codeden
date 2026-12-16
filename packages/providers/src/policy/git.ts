import { type RiskAssessment, risky, SAFE } from "./assessment";

/** What the git rules know about the session. */
export interface GitContext {
  /** The branch the session owns (SessionOptions.ownBranch). */
  ownBranch?: string;
  /** The branch checked out in the worktree, read when needed. */
  currentBranch?: () => string | undefined;
  /**
   * The branch the checked-out branch tracks (its upstream, which `git branch -u` retargets),
   * read when needed. A bare push goes there, not to the branch's own name.
   */
  upstreamBranch?: () => string | undefined;
  /** True when the command runs in the session's worktree (not `cd`'d or `-C`'d elsewhere). */
  inWorktree: boolean;
}

/**
 * The subcommand `git <args>` names, the words after it, and whether it runs in another directory
 * (`-C dir`, `--git-dir`, `--work-tree`). Skips the global options like `-C dir` / `-c k=v`.
 */
function gitCommand(args: string[]): {
  sub: string | undefined;
  raw: string[];
  elsewhere: boolean;
} {
  let i = 0;
  let elsewhere = false;
  while (i < args.length && args[i]?.startsWith("-")) {
    const option = args[i] as string;
    if (option === "-C" || option.startsWith("--git-dir") || option.startsWith("--work-tree")) {
      elsewhere = true;
    }
    i +=
      option === "-c" || option === "-C" || option === "--git-dir" || option === "--work-tree"
        ? 2
        : 1;
  }
  return { sub: args[i]?.toLowerCase(), raw: args.slice(i + 1), elsewhere };
}

/**
 * Git rules of the risk classifier (§11.2): pushes that aren't the session's own branch, force
 * pushes, deleting refs, global config. `args` keep their case (`-D` is not `-d`, branch names
 * are case-sensitive).
 */
export function classifyGit(
  args: string[],
  ctx: GitContext = { inWorktree: false },
): RiskAssessment {
  const { sub, raw, elsewhere } = gitCommand(args);
  const rest = raw.map((a) => a.toLowerCase());
  if (sub === "push") {
    return classifyPush(raw, { ...ctx, inWorktree: ctx.inWorktree && !elsewhere });
  }
  if (sub === "branch" && deletesUnmerged(raw)) {
    return risky("git_destructive", "Deletes a branch with unmerged work (-D)");
  }
  if (sub === "tag" && rest.some((a) => a === "-d" || a === "--delete")) {
    return risky("git_destructive", "Deletes a tag");
  }
  if (sub === "update-ref" && rest.includes("-d")) return risky("git_destructive", "Deletes a ref");
  if (sub === "config" && (rest.includes("--global") || rest.includes("--system"))) {
    if (writesConfig(rest)) return risky("outside_worktree", "Changes global git configuration");
  }
  return SAFE;
}

/**
 * `git branch` deleting without the merged check: `-D`, or `-d`/`--delete` with `--force`.
 * A plain `-d` refuses to delete unmerged work, so it is safe.
 */
function deletesUnmerged(args: string[]): boolean {
  const short = args.filter((a) => /^-[a-zA-Z]+$/.test(a));
  if (short.some((a) => a.includes("D"))) return true;
  const deletes = args.includes("--delete") || short.some((a) => a.includes("d"));
  const force = args.includes("--force") || short.some((a) => a.includes("f"));
  return deletes && force;
}

/** `git push` options that take the next word as their value. */
const PUSH_VALUED = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

/**
 * Force pushes, remote deletions and pushes of any branch but the session's own ask: a plain
 * `git push origin HEAD:main` would land work on the default branch without the pull request,
 * the second reading or CI. A force push with a lease (`--force-with-lease`) of the session's
 * own branch doesn't: it only rewrites the session's own work, and the lease refuses if someone
 * else pushed there since.
 */
function classifyPush(args: string[], ctx: GitContext): RiskAssessment {
  const flags = args.filter((a) => a.startsWith("-")).map((a) => a.toLowerCase());
  const operands = args.filter((a, i) => !a.startsWith("-") && !PUSH_VALUED.has(args[i - 1] ?? ""));
  if (operands.some((a) => a.startsWith("+") && a.length > 1)) {
    return risky("git_destructive", "Force-pushes a refspec");
  }
  if (
    flags.includes("--delete") ||
    flags.includes("-d") ||
    operands.some((a) => a.startsWith(":") && a.length > 1)
  ) {
    return risky("git_destructive", "Deletes a remote branch");
  }
  // `--repo` already gives the remote, so every operand is a refspec, not the remote.
  const repoGiven = flags.some((a) => a === "--repo" || a.startsWith("--repo="));
  const own = pushesOwnBranch(flags, repoGiven ? operands : operands.slice(1), ctx);
  const hard = flags.some((a) => a === "--force" || a === "--mirror" || /^-[a-z]*f[a-z]*$/.test(a));
  const lease = flags.some((a) => a.startsWith("--force-with-lease"));
  if (hard || (lease && !own)) {
    return risky("git_destructive", "Force-pushes, which can overwrite remote history");
  }
  if (!own) return risky("git_destructive", "Pushes a ref that isn't the session's own branch");
  return SAFE;
}

/** True when every ref the push updates is the session's own branch. */
function pushesOwnBranch(flags: string[], refspecs: string[], ctx: GitContext): boolean {
  const own = ctx.ownBranch;
  if (!own || !ctx.inWorktree) return false;
  if (flags.some((a) => ["--all", "--branches", "--tags", "--mirror", "--prune"].includes(a))) {
    return false;
  }
  const current = () => ctx.currentBranch?.();
  if (refspecs.length === 0) {
    // A bare push follows the branch's configured upstream, which `git branch -u origin/main`
    // can retarget away from the branch's own name (#115).
    return current() === own && ctx.upstreamBranch?.() === own;
  }
  return refspecs.every((spec) => {
    const [src = "", dst] = spec.split(":");
    const target = (dst ?? (src === "HEAD" || src === "@" ? current() : src))?.replace(
      /^refs\/heads\//,
      "",
    );
    return target === own;
  });
}

/**
 * True when `git <args>` may retarget the checked-out branch's upstream away from `own` (#131):
 * `git branch -u`/`--set-upstream-to`/`--unset-upstream`, or a write of its `branch.<name>.merge`
 * config. False when it leaves the upstream alone, or provably sets it to `own`. A command line
 * is classified before any of it runs, so a bare push after such a command must not trust the
 * upstream read now.
 */
export function retargetsUpstream(
  args: string[],
  current: string | undefined,
  own: string | undefined,
): boolean {
  if (!current || !own) return false;
  const { sub, raw } = gitCommand(args);
  if (sub === "branch") return branchRetargets(raw, own);
  if (sub === "config") return configRetargets(raw, current, own);
  return false;
}

/**
 * True when `target` provably names `own`: the branch itself, `refs/heads/…`, or `<remote>/…`
 * (what `git branch -u origin/<branch>` writes as the merge ref). Anything else may name another
 * branch, so it counts as a retarget away.
 */
function tracksOwn(target: string, own: string): boolean {
  const name = target.replace(/^refs\/heads\//, "");
  if (!name || name.startsWith("-")) return false;
  return name === own || (name.includes("/") && name.slice(name.indexOf("/") + 1) === own);
}

/** True when `git branch <args>` sets the upstream to something that may not be `own`. */
function branchRetargets(args: string[], own: string): boolean {
  let seen = false;
  let away = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") break;
    let target: string | undefined;
    if (arg === "--unset-upstream") {
      seen = true;
      away = true;
      continue;
    }
    if (arg === "-u" || arg === "--set-upstream-to") {
      i += 1;
      target = args[i];
    } else if (arg.startsWith("--set-upstream-to=")) {
      target = arg.slice("--set-upstream-to=".length);
    } else if (/^-[^-]*u/.test(arg)) {
      // A short option with `-u` in it: `-fu origin/main`, or `-uorigin/main`.
      const glued = arg.slice(arg.indexOf("u") + 1);
      if (!glued) i += 1;
      target = glued || args[i];
    } else continue;
    seen = true;
    away = target === undefined || !tracksOwn(target, own);
  }
  return seen && away;
}

/** `git config` writing options whose result can't be read as one merge ref. */
const CONFIG_MERGE_UNKNOWN = new Set(["--unset", "--unset-all", "--add", "--edit", "-e"]);

/** True when `git config <args>` writes `branch.<current>.merge` to something that may not be `own`. */
function configRetargets(args: string[], current: string, own: string): boolean {
  if (!writesConfig(args)) return false;
  const positional = configWords(args);
  const named = /^branch\.(.*)\.merge$/i.exec(positional[0] ?? "");
  if (!named || named[1] !== current) return false;
  if (args.some((a) => CONFIG_MERGE_UNKNOWN.has(a.toLowerCase()))) return true;
  const value = positional[1];
  return value === undefined || !tracksOwn(value, own);
}

/** `git config` options and subcommands that change the configuration. */
const CONFIG_WRITES = new Set([
  "--unset",
  "--unset-all",
  "--add",
  "--replace-all",
  "--edit",
  "-e",
  "--rename-section",
  "--remove-section",
  "set",
  "unset",
  "edit",
  "rename-section",
  "remove-section",
]);
/** `git config` options and subcommands that only read. */
const CONFIG_READS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--get-color",
  "--get-colorbool",
  "--list",
  "-l",
  "get",
  "list",
]);
/** `git config` options that take the next word as their value. */
const CONFIG_VALUED = new Set(["--type", "--default", "--file", "-f", "--blob", "--comment"]);

/** The words of `git config <rest>` that aren't options or an option's value: names and values. */
function configWords(rest: string[]): string[] {
  return rest.filter((a, i) => !a.startsWith("-") && !CONFIG_VALUED.has(rest[i - 1] ?? ""));
}

/**
 * True when `git config <rest>` changes something: a writing option or subcommand, or a name
 * and a value (`git config --global user.name x`). A bare name reads it.
 */
export function writesConfig(rest: string[]): boolean {
  const positional = configWords(rest);
  // Subcommands (`git config get x`) come first; a later `list` is a value.
  const named = (set: Set<string>) =>
    rest.some((a) => a.startsWith("-") && set.has(a)) || set.has(positional[0] ?? "");
  if (named(CONFIG_WRITES)) return true;
  if (named(CONFIG_READS)) return false;
  return positional.length !== 1;
}
