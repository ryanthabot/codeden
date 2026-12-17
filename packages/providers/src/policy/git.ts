import { type RiskAssessment, risky, SAFE } from "./assessment";
import { matchesLong } from "./read-only-options";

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
  /**
   * The values git config has for a key where the command runs (`push.default`,
   * `remote.<remote>.push`, ...), highest priority first, read when needed. The command line's
   * `-c` settings are read by the classifier itself and come before these.
   */
  config?: (key: string) => readonly string[] | undefined;
  /** True when the command runs in the session's worktree (not `cd`'d or `-C`'d elsewhere). */
  inWorktree: boolean;
}

/**
 * git's global options that take a value: the next word, or the rest of their own word. A
 * separate `--exec-path` is git's no-argument form (it prints the path and exits), but reading it
 * as a value only makes the classifier look further into the line, never less. Shared with the
 * write-target and tool-script readers, so every copy of the list skips the same options.
 */
export const GIT_GLOBAL_VALUED = [
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
];
/** git's global options that work in another repository or work tree. */
const GIT_GLOBAL_ELSEWHERE = ["--git-dir", "--work-tree"];

/** True when `name` (a long option without its value) names one of `options`, as git accepts. */
function namesGlobal(name: string, options: readonly string[]): boolean {
  return options.some((option) => option.startsWith(name));
}

/**
 * The subcommand `git <args>` names, the words after it, and whether it runs in another directory
 * (`-C dir`, `-Cdir`, `--git-dir`, `--work-tree`). Skips the global options that take a value,
 * separate or glued (`-c k=v`, `--namespace ns`, `--exec-path=/x`).
 */
function gitCommand(args: string[]): {
  sub: string | undefined;
  raw: string[];
  elsewhere: boolean;
  settings: Map<string, string[]>;
} {
  let i = 0;
  let elsewhere = false;
  // `-c k=v` settings change what the command does (a push's refspecs, a folder), so keep them.
  const settings = new Map<string, string[]>();
  while (i < args.length && args[i]?.startsWith("-")) {
    const option = args[i] as string;
    if (option.startsWith("--")) {
      const [name = "", ...value] = option.split("=");
      if (name.length > 2) {
        if (namesGlobal(name, GIT_GLOBAL_ELSEWHERE)) elsewhere = true;
        if (value.length === 0 && namesGlobal(name, GIT_GLOBAL_VALUED)) i += 1;
        // `--config-env=name=VAR` sets a config value from the environment: its value isn't
        // known here, so it counts as an unknown one.
        if (namesGlobal(name, ["--config-env"])) {
          const setting = value.length > 0 ? value.join("=") : (args[i + 1] ?? "");
          const key = setting.split("=")[0]?.toLowerCase();
          if (key) settings.set(key, [...(settings.get(key) ?? []), "?"]);
        }
      }
      i += 1;
      continue;
    }
    // A cluster of short options (`-pC dir`): -C and -c take the rest of the word or the next one.
    let takesValue = false;
    for (let k = 1; k < option.length; k += 1) {
      const letter = option[k] as string;
      if (letter !== "C" && letter !== "c") continue;
      if (letter === "C") elsewhere = true;
      if (letter === "c") {
        // `-c k=v`, `-ck=v` or `-pc k=v`: the setting after the letter, else the next word.
        const setting = option.slice(k + 1) || (args[i + 1] ?? "");
        const eq = setting.indexOf("=");
        const name = (eq < 0 ? setting : setting.slice(0, eq)).toLowerCase();
        const value = eq < 0 ? "true" : setting.slice(eq + 1);
        if (name) settings.set(name, [...(settings.get(name) ?? []), value]);
      }
      takesValue = k === option.length - 1;
      break;
    }
    i += takesValue ? 2 : 1;
  }
  return { sub: args[i]?.toLowerCase(), raw: args.slice(i + 1), elsewhere, settings };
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
  const { sub, raw, elsewhere, settings } = gitCommand(args);
  const rest = raw.map((a) => a.toLowerCase());
  if (sub === "push") {
    return classifyPush(raw, { ...ctx, inWorktree: ctx.inWorktree && !elsewhere }, settings);
  }
  if (sub === "branch" && deletesUnmerged(raw)) {
    return risky("git_destructive", "Deletes a branch with unmerged work (-D)");
  }
  if (sub === "tag" && rest.some((a) => a === "-d" || matchesLong(a, "--delete"))) {
    return risky("git_destructive", "Deletes a tag");
  }
  if (sub === "update-ref" && rest.includes("-d")) return risky("git_destructive", "Deletes a ref");
  if (
    sub === "config" &&
    rest.some((a) => matchesLong(a, "--global") || matchesLong(a, "--system"))
  ) {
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
  const deletes =
    args.some((a) => matchesLong(a, "--delete")) || short.some((a) => a.includes("d"));
  const force = args.some((a) => matchesLong(a, "--force")) || short.some((a) => a.includes("f"));
  return deletes && force;
}

/** `git push` long options that take the next word as their value. */
const PUSH_VALUED_LONG = ["push-option", "repo", "receive-pack", "exec"];
/** `git push` short options that take a value (`-o x`, `-ox`, at the end of a cluster). */
const PUSH_VALUED_SHORT = "o";
/** `git push` long options that push (or prune) refs beyond the session's own branch. */
const PUSH_ALL_LONG = ["all", "branches", "tags", "mirror", "prune"];

/**
 * True when `flag` (a long option name, without `--`) names one of `options`, exactly or by the
 * unambiguous prefix git accepts. The option must start with the flag, so `--force-with-lease`
 * does not read as `--force` (git's exact match wins, and a lease only rewrites the leased ref).
 */
function namesLong(flag: string, options: string[]): boolean {
  return options.some((option) => option.startsWith(flag));
}

interface PushArgs {
  /** Short option letters, lowercased (`-ud` gives `u` and `d`). */
  short: Set<string>;
  /** Long option names without `--`, lowercased and without their `=value`. */
  long: string[];
  /** The remote and refspecs: everything that is not an option or an option's value. */
  operands: string[];
  /** The programs `--exec`/`--receive-pack` name, in order. */
  programs: string[];
}

/**
 * Splits `git push` arguments like git reads them: clustered short options (`-ud` is `-u -d`),
 * long options by name (an unambiguous prefix names one), and the words their values use up.
 */
function parsePushArgs(args: string[]): PushArgs {
  const short = new Set<string>();
  const long: string[] = [];
  const operands: string[] = [];
  const programs: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const [raw = "", ...inline] = arg.slice(2).split("=");
      const name = raw.toLowerCase();
      long.push(name);
      const valued = PUSH_VALUED_LONG.filter((option) => option.startsWith(name));
      if (valued.length === 1) {
        const value = inline.length > 0 ? inline.join("=") : args[i + 1];
        if ((valued[0] === "exec" || valued[0] === "receive-pack") && value) programs.push(value);
        if (inline.length === 0) i += 1;
      }
    } else if (arg.startsWith("-") && arg.length > 1) {
      const letters = arg.slice(1).toLowerCase();
      for (let j = 0; j < letters.length; j += 1) {
        const letter = letters[j] as string;
        short.add(letter);
        if (PUSH_VALUED_SHORT.includes(letter)) {
          if (j === letters.length - 1) i += 1; // the value is the next word
          break;
        }
      }
    } else {
      operands.push(arg);
    }
  }
  return { short, long, operands, programs };
}

/**
 * The programs `git push <args>` runs as its receive-pack side: the values of `--exec` and
 * `--receive-pack`, git's long-option abbreviations included. A local-path remote runs that
 * program on this machine, so the classifier judges it like a command line.
 */
export function pushPrograms(args: string[]): string[] {
  return parsePushArgs(args).programs;
}

/**
 * Force pushes, remote deletions and pushes of any branch but the session's own ask: a plain
 * `git push origin HEAD:main` would land work on the default branch without the pull request,
 * the second reading or CI. A force push with a lease (`--force-with-lease`) of the session's
 * own branch doesn't: it only rewrites the session's own work, and the lease refuses if someone
 * else pushed there since.
 */
function classifyPush(
  args: string[],
  ctx: GitContext,
  settings: Map<string, string[]>,
): RiskAssessment {
  const push = parsePushArgs(args);
  const names = (options: string[]) => push.long.some((flag) => namesLong(flag, options));
  if (push.operands.some((a) => a.startsWith("+") && a.length > 1)) {
    return risky("git_destructive", "Force-pushes a refspec");
  }
  if (
    names(["delete"]) ||
    push.short.has("d") ||
    push.operands.some((a) => a.startsWith(":") && a.length > 1)
  ) {
    return risky("git_destructive", "Deletes a remote branch");
  }
  // `--repo` already gives the remote, so every operand is a refspec, not the remote.
  const repoGiven = names(["repo"]);
  const remote = repoGiven ? optionValue(args, "--repo") : push.operands[0];
  const own = pushesOwnBranch(
    push.long,
    repoGiven ? push.operands : push.operands.slice(1),
    ctx,
    settings,
    remote,
  );
  const hard = names(["force", "mirror"]) || push.short.has("f");
  const lease = names(["force-with-lease"]);
  if (hard || (lease && !own)) {
    return risky("git_destructive", "Force-pushes, which can overwrite remote history");
  }
  if (!own) return risky("git_destructive", "Pushes a ref that isn't the session's own branch");
  return SAFE;
}

/**
 * True when every ref the push updates is the session's own branch. A push without refspecs
 * follows git's config, not only the upstream (#129): `remote.<remote>.mirror` pushes every ref,
 * `remote.<remote>.push` gives the refspecs, and else `push.default` decides (`matching` pushes
 * every branch on both ends, main included). `-c` settings come first, then the repository's and
 * the user's config.
 */
function pushesOwnBranch(
  flags: string[],
  refspecs: string[],
  ctx: GitContext,
  settings: Map<string, string[]>,
  remote: string | undefined,
): boolean {
  const own = ctx.ownBranch;
  if (!own || !ctx.inWorktree) return false;
  if (flags.some((flag) => namesLong(flag, PUSH_ALL_LONG))) return false;
  const current = () => ctx.currentBranch?.();
  const branch = current();
  const single = (key: string): string | undefined => {
    const fromArgs = settings.get(key.toLowerCase());
    if (fromArgs?.length) return fromArgs.at(-1);
    return ctx.config?.(key)?.[0];
  };
  const all = (key: string): string[] => [
    ...(settings.get(key.toLowerCase()) ?? []),
    ...(ctx.config?.(key) ?? []),
  ];
  // The remote a bare push uses: the one named, else git's default for the branch.
  const target =
    remote ??
    single("remote.pushDefault") ??
    (branch ? single(`branch.${branch}.remote`) : undefined) ??
    "origin";
  // A mirroring remote pushes every ref, whatever refspecs the command line gives.
  if (isTrue(single(`remote.${target}.mirror`))) return false;
  if (refspecs.length === 0) {
    if (branch !== own) return false;
    // remote.<remote>.push overrides push.default, and can name any branch.
    const configured = all(`remote.${target}.push`);
    if (configured.length > 0) {
      return configured.every(
        (spec) =>
          !spec.startsWith("+") && !spec.startsWith(":") && isOwnRefspec(spec, current, own),
      );
    }
    const mode = (single("push.default") ?? "simple").toLowerCase();
    if (mode === "nothing") return true;
    if (mode === "matching") return false;
    if (mode === "current") return true;
    if (mode === "upstream" || mode === "tracking" || mode === "simple") {
      // A bare push follows the branch's configured upstream, which `git branch -u origin/main`
      // can retarget away from the branch's own name (#115), and `-c branch.<name>.merge` too.
      // Git can hold several merges; every one must be the session's branch.
      const merges = all(`branch.${branch}.merge`);
      const upstreams =
        merges.length > 0
          ? merges.map((merge) => /^refs\/heads\/(.+)$/.exec(merge)?.[1])
          : [ctx.upstreamBranch?.()];
      return upstreams.every((upstream) => upstream === own);
    }
    return false;
  }
  return refspecs.every((spec) => isOwnRefspec(spec, current, own));
}

/** True when the refspec updates only `own`: its destination, or its source when it has none. */
function isOwnRefspec(spec: string, current: () => string | undefined, own: string): boolean {
  const [src = "", dst] = spec.split(":");
  const target = (dst ?? (src === "HEAD" || src === "@" ? current() : src))?.replace(
    /^refs\/heads\//,
    "",
  );
  return target === own;
}

/** Git's boolean config values: an explicit false (or an empty value) is false, anything else true. */
function isTrue(value: string | undefined): boolean {
  return value !== undefined && !/^(|false|no|off|0)$/i.test(value);
}

/** The value of a long option given as `--name value` or `--name=value`. */
function optionValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === name) return args[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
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
