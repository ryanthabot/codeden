import { binName, unwrap } from "./command-words";
import { type DeleteContext, listedPaths } from "./deletes";
import { GIT_GLOBAL_VALUED, pushPrograms } from "./git";
import type { InlineScript } from "./inline-scripts";
import { matchesLong } from "./read-only-options";
import { readFd, readFind, xargsCommand } from "./search-runs";
import type { SimpleCommand } from "./shell";
import type { Feed } from "./stdin-scripts";

/**
 * Commands that a tool runs for the command line (§11.2), beside the shells' own inline scripts
 * (`./inline-scripts`): git (`rebase --exec`, `bisect run`, `submodule foreach`, an alias, an
 * `ext::` URL or another setting given with `-c` that names a command), `awk`'s `system()` and
 * pipes, sed's `e` command and `e` substitution flag, `trap`,
 * `alias`, what `find -exec`, `fd -x`, `xargs` and GNU `parallel` run on what they are given, the
 * tool a package runner starts (`npx rimraf x`, `pnpm exec`, `uv run`, and a file tool a package
 * manager runs by name: `pnpm rimraf x`, `yarn run cpy a b`), what `dotenv` runs, and a PowerShell
 * script block made from a string. Each is judged like a command line of its own.
 */

/** More folders or piped paths than this are not each tried in a command run on them. */
const MAX_PLACES = 4;

/** A command given as words (`find -exec rm {} ;`), judged as it is. */
function ran(cmd: SimpleCommand, words: string[]): InlineScript {
  const command: SimpleCommand = { words, writes: [], nested: [], vars: cmd.vars };
  return { text: words.join(" "), dialect: "posix", commands: [command] };
}

/** A command line given as one string. `expands`: the shell filled in parts of it. */
const line = (text: string, expands = false): InlineScript => ({
  text,
  dialect: "posix",
  dynamic: expands,
});

const expands = (cmd: SimpleCommand, word: string): boolean =>
  cmd.vars?.has(word) === true || word.includes("`");

/** Git's global options that take the next word. */
const GIT_VALUED = new Set(GIT_GLOBAL_VALUED);
/**
 * A setting given with `-c` whose value git runs: `alias.x=!cmd`, any `!cmd`, a pager or editor,
 * a filter, a merge or diff tool, a helper.
 */
const GIT_RUNS =
  /^(?:[\w.-]+=!|(?:core\.(?:pager|editor|sshcommand|fsmonitor|gitproxy|askpass)|sequence\.editor|diff\.external|pager\.[\w-]+|filter\.[\w.-]+\.(?:clean|smudge|process)|(?:merge|diff)tool\.[\w.-]+\.cmd|diff\.[\w.-]+\.(?:command|textconv)|merge\.[\w.-]+\.driver|credential\.(?:[^=]*\.)?helper|gpg\.(?:\w+\.)?program|uploadpack\.packobjectshook)=)(.+)$/is;
/**
 * A variable set for one git command whose value git runs. `GIT_SSH` is read when
 * `GIT_SSH_COMMAND` is not set.
 */
const GIT_ENV =
  /^GIT_(?:EDITOR|SEQUENCE_EDITOR|PAGER|SSH_COMMAND|SSH|EXTERNAL_DIFF|ASKPASS|PROXY_COMMAND)=(.+)$/s;
/** A URL whose command git's ext transport runs: `ext::<command>`. */
const EXT_URL = /^ext::(.+)$/s;
/** Options whose value git runs as a command line, by subcommand. */
const GIT_EXEC: Record<string, RegExp> = {
  rebase: /^(?:-x|--exec)$/,
  difftool: /^(?:-x|--extcmd)$/,
  "filter-branch": /^--(?:tree|index|msg|env|commit|parent|tag-name)-filter$/,
};

/**
 * A git alias value split into words the way git does (`split_cmdline`): whitespace separates,
 * single and double quotes group (and are dropped), and a backslash escapes the next character
 * outside single quotes. Git reads `#` as an ordinary word there, never a comment, and an
 * unclosed quote makes it die before running anything.
 */
function aliasWords(alias: string): string[] {
  const words: string[] = [];
  let word = "";
  let any = false;
  let quoted = "";
  for (let i = 0; i < alias.length; i += 1) {
    const c = alias[i] as string;
    if (!quoted && /\s/.test(c)) {
      if (any) words.push(word);
      word = "";
      any = false;
    } else if (!quoted && (c === "'" || c === '"')) {
      quoted = c;
      any = true;
    } else if (c === quoted) {
      quoted = "";
      any = true;
    } else if (c === "\\" && quoted !== "'" && i + 1 < alias.length) {
      // Outside single quotes a backslash escapes the next character (git's `split_cmdline`).
      const next = alias[++i] as string;
      if (next !== "\n") word += next;
      any = true;
    } else {
      word += c;
      any = true;
    }
  }
  if (any) words.push(word);
  return words;
}

function gitScripts(cmd: SimpleCommand, args: string[]): InlineScript[] {
  const out: InlineScript[] = [];
  for (const assign of unwrap(cmd.words).assigns) {
    const value = GIT_ENV.exec(assign)?.[1];
    if (value) out.push(line(value, expands(cmd, assign)));
    // A config value set through the environment can name an ext:: URL (GIT_CONFIG_VALUE_n is the
    // value itself; GIT_CONFIG_PARAMETERS carries name=value pairs).
    const config = /^GIT_CONFIG_(?:VALUE_\d+|PARAMETERS)=(.+)$/s.exec(assign)?.[1];
    if (config) {
      const ext =
        EXT_URL.exec(config)?.[1] ?? /[=\s]ext::(.+)$/s.exec(config)?.[1]?.replace(/['"]$/, "");
      if (ext) out.push(line(ext, expands(cmd, assign)));
    }
  }
  /** Plain `-c alias.<name>=<git command>` settings: git expands them into another git command. */
  const aliases = new Map<string, string>();
  let i = 0;
  for (; i < args.length && args[i]?.startsWith("-"); i += 1) {
    const option = args[i] as string;
    // `-c name=value`, or written together: `-cname=value`.
    const attached = /^-c(.+)$/s.exec(option)?.[1];
    if (!GIT_VALUED.has(option) && attached === undefined) continue;
    if (attached === undefined) i += 1;
    const value = attached ?? args[i] ?? "";
    const runs = option.startsWith("-c") ? GIT_RUNS.exec(value) : null;
    if (runs) out.push(line(runs[1] as string, expands(cmd, value)));
    if (option.startsWith("-c")) {
      // An ext:: URL can be smuggled as the value of any config key (e.g. remote.origin.url).
      const configValue = value.slice(value.indexOf("=") + 1);
      const ext = value.includes("=") ? EXT_URL.exec(configValue)?.[1] : undefined;
      if (ext) out.push(line(ext, expands(cmd, value)));
    }
    const alias = /^alias\.([\w.-]+)=(.+)$/s.exec(value);
    if (alias && !(alias[2] as string).startsWith("!"))
      aliases.set((alias[1] as string).toLowerCase(), alias[2] as string);
  }
  const sub = args[i]?.toLowerCase() ?? "";
  const rest = args.slice(i + 1);
  // git's ext transport runs what follows `ext::` as a command of its own. A setting can turn the
  // protocol off, but the environment can turn it back on, so the command is judged either way.
  for (const arg of rest) {
    const command = EXT_URL.exec(arg)?.[1];
    if (command) out.push(line(command, expands(cmd, arg)));
  }
  // git splits an alias value into words itself and runs them as a git command, with the
  // alias's own arguments after them: judge them as words, not as a shell line, where a `#`
  // would hide the rest and a quoted argument would be split. It expands the result again while
  // it names another alias, and refuses a loop, so the chain is followed to the command it runs.
  let words = args.slice(i);
  const seen = new Set<string>();
  let expanded = false;
  for (;;) {
    const name = words[0]?.toLowerCase() ?? "";
    const alias = aliases.get(name);
    if (!alias || seen.has(name)) break;
    seen.add(name);
    expanded = true;
    words = [...aliasWords(alias), ...words.slice(1)];
  }
  if (expanded) {
    const script = ran(cmd, ["git", ...words]);
    out.push({ ...script, dynamic: words.some((w) => expands(cmd, w)) });
  }
  const exec = GIT_EXEC[sub];
  for (const [k, arg] of rest.entries()) {
    if (!exec) break;
    const [name = "", ...value] = arg.split("=");
    // `-x cmd`, `--exec=cmd`, and git's short forms `-ix cmd` and `-xcmd`.
    const short = sub === "rebase" ? /^-[a-wyz]*x(.*)$/s.exec(arg) : null;
    const given =
      exec.test(arg) || short?.[1] === ""
        ? rest[k + 1]
        : exec.test(name)
          ? value.join("=")
          : short?.[1];
    if (given) out.push(line(given, expands(cmd, given)));
  }
  // `--exec`/`--receive-pack` name the program git runs as push's receive-pack side; with a
  // local-path remote it runs on this machine.
  if (sub === "push") {
    for (const program of pushPrograms(rest)) out.push(line(program, expands(cmd, program)));
  }
  if (sub === "bisect" && rest[0] === "run" && rest.length > 1) out.push(ran(cmd, rest.slice(1)));
  if (sub === "submodule" && rest.includes("foreach")) {
    const words = rest.slice(rest.indexOf("foreach") + 1).filter((a) => !a.startsWith("-"));
    if (words.length > 0)
      out.push(
        line(
          words.join(" "),
          words.some((w) => expands(cmd, w)),
        ),
      );
  }
  return out;
}

/** awk's `system("…")`, `print | "…"` and `"…" | getline`, with the command as one string. */
const AWK_RUNS = [
  /\bsystem\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g,
  /\|&?\s*"((?:[^"\\]|\\.)*)"/g,
  /"((?:[^"\\]|\\.)*)"\s*\|&?\s*getline\b/g,
];

function awkScripts(args: string[]): InlineScript[] {
  const out: InlineScript[] = [];
  for (const program of args) {
    let found = 0;
    for (const pattern of AWK_RUNS) {
      for (const match of program.matchAll(pattern)) {
        found += 1;
        out.push(line((match[1] as string).replace(/\\(["\\/])/g, "$1")));
      }
    }
    // A command built from the input (`system("rm " $1)`) is only known when it runs.
    const calls = program.match(/\bsystem\s*\(/g)?.length ?? 0;
    if (calls > found) out.push(line(/\bsystem\s*\(\s*"([^"]*)"/.exec(program)?.[1] ?? "", true));
  }
  return out;
}

/**
 * The end of a sed regexp that starts at `from`, after its closing `delim`: a backslash escapes
 * the next character, and a `/` inside a bracket expression does not close it.
 */
function regexEnd(script: string, from: number, delim: string): number {
  let bracket = false;
  let opened = false;
  for (let i = from; i < script.length; i += 1) {
    const c = script[i] as string;
    if (c === "\\") i += 1;
    else if (c === "\n") return i;
    else if (!bracket && c === delim) return i + 1;
    else if (c === "[" && !bracket) {
      bracket = true;
      opened = true;
    } else if (c === "]" && bracket && !opened) bracket = false;
    else opened = false;
  }
  return script.length;
}

/** A command sed runs: its text, and whether some of it is only known when it runs. */
interface SedRun {
  text: string;
  dynamic: boolean;
}

/**
 * The shell commands a sed script runs: the text after an `e` command (or the pattern space,
 * which isn't written out, when it has none), and the replacement of a substitution with the
 * `e` flag (the whole pattern space runs, so only the replacement is known). Sed's script
 * syntax is read command by command, so an `e` inside another command's text or a filename is
 * not taken for one.
 */
function sedRuns(script: string): SedRun[] {
  const out: SedRun[] = [];
  const n = script.length;
  let i = 0;
  const digits = () => {
    while (i < n && /\d/.test(script[i] as string)) i += 1;
  };
  const spaces = () => {
    while (i < n && (script[i] === " " || script[i] === "\t")) i += 1;
  };
  /** An address: a line number (with `~step`), `$`, `/regexp/` or `\cregexpc`. */
  const address = () => {
    if (script[i] === "$") i += 1;
    else if (/\d/.test(script[i] ?? "")) {
      digits();
      if (script[i] === "~") {
        i += 1;
        digits();
      }
    } else if (script[i] === "/") i = regexEnd(script, i + 1, "/");
    else if (script[i] === "\\" && script[i + 1] !== undefined)
      i = regexEnd(script, i + 2, script[i + 1] as string);
  };
  /** Skip a label or a version, which ends at a `;` or the line's end. */
  const toSeparator = () => {
    while (i < n && script[i] !== "\n" && script[i] !== ";") i += 1;
  };
  /** Skip to the line's end (a comment, an `e` command's text, a filename). */
  const toNewline = () => {
    while (i < n && script[i] !== "\n") i += 1;
  };
  /** Skip an a/i/c text, with its `\` continuations. */
  const toLineEnd = () => {
    while (i < n && script[i] !== "\n") i += script[i] === "\\" ? 2 : 1;
  };
  /** The `e` command: the rest of the line, or the pattern space when there is none. */
  const execute = () => {
    const start = i;
    toNewline();
    const text = script.slice(start, i).replace(/^[ \t]+/, "");
    out.push({ text, dynamic: text === "" });
  };
  /** `s<delim>regexp<delim>replacement<delim>flags`. */
  const substitution = () => {
    const delim = script[i];
    if (delim === undefined || delim === "\\" || delim === "\n") {
      toLineEnd();
      out.push({ text: "", dynamic: true });
      return;
    }
    i = regexEnd(script, i + 1, delim);
    const start = i;
    while (i < n && script[i] !== "\n" && script[i] !== delim) i += script[i] === "\\" ? 2 : 1;
    const replacement = script.slice(start, i);
    if (script[i] === delim) i += 1;
    let flags = "";
    while (i < n && !/[;\n}#]/.test(script[i] as string)) {
      const c = script[i] as string;
      flags += c;
      i += 1;
      // The `w` flag's filename runs to the line's end: an `e` after it is part of the name.
      if (c === "w" || c === "W") {
        toLineEnd();
        break;
      }
    }
    if (flags.includes("e")) out.push({ text: replacement, dynamic: true });
  };
  /** `y<delim>src<delim>dst<delim>`. */
  const transliterate = () => {
    const delim = script[i];
    if (delim === undefined || delim === "\n") {
      toLineEnd();
      return;
    }
    for (let part = 0; part < 2; part += 1) {
      while (i < n && script[i] !== "\n" && script[i] !== delim) i += script[i] === "\\" ? 2 : 1;
      if (script[i] === delim) i += 1;
    }
  };
  while (i < n) {
    const c = script[i] as string;
    if (c === " " || c === "\t" || c === "\n" || c === ";" || c === "}") {
      i += 1;
      continue;
    }
    if (c === "#") {
      toNewline();
      continue;
    }
    address();
    spaces();
    if (script[i] === ",") {
      i += 1;
      spaces();
      if (script[i] === "+" || script[i] === "~") {
        i += 1;
        digits();
      } else address();
      spaces();
    }
    if (script[i] === "!") {
      i += 1;
      spaces();
    }
    const command = script[i];
    if (command === undefined) break;
    i += 1;
    if (command === "s") substitution();
    else if (command === "y") transliterate();
    else if (command === "e") execute();
    // An a/i/c text may continue on the next line with a `\`.
    else if (/[aic]/.test(command)) toLineEnd();
    // File names (r/R/w/W) and comments run to the line's end.
    else if (/[rRwW#]/.test(command)) toNewline();
    // Labels and GNU sed's version, which end at a `;`.
    else if (/[:btTv]/.test(command)) toSeparator();
  }
  return out;
}

/**
 * The commands a `sed` runs through its `e` command or an `e` substitution flag. Scripts come
 * from `-e` (also inside a cluster such as `-ne`, with the rest of the word as the script) and
 * `--expression` (abbreviations count), else from the first operand; with a script file (`-f`)
 * the operand is a file, and the script it holds is not read.
 */
function sedScripts(cmd: SimpleCommand, args: string[]): InlineScript[] {
  const scripts: { text: string; word: string }[] = [];
  const operands: { text: string; word: string }[] = [];
  let explicit = false;
  let fromFile = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      operands.push(...args.slice(i + 1).map((word) => ({ text: word, word })));
      break;
    }
    if (arg.startsWith("--")) {
      if (matchesLong(arg, "--file")) fromFile = true;
      else if (matchesLong(arg, "--expression")) {
        explicit = true;
        const at = arg.indexOf("=");
        if (at >= 0) scripts.push({ text: arg.slice(at + 1), word: arg });
        else {
          scripts.push({ text: args[i + 1] ?? "", word: args[i + 1] ?? "" });
          i += 1;
        }
      } else if (matchesLong(arg, "--line-length") && !arg.includes("=")) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      for (let j = 1; j < arg.length; j += 1) {
        const c = arg[j] as string;
        // `-i`/`-I` edit in place (letters after are the backup suffix), `-f` reads a script file.
        if (c === "i" || c === "I" || c === "f") {
          if (c === "f") fromFile = true;
          break;
        }
        if (c === "e" || c === "l") {
          const attached = arg.slice(j + 1);
          const value = attached || args[i + 1] || "";
          if (!attached) i += 1;
          if (c === "e") {
            explicit = true;
            scripts.push({ text: value, word: attached ? arg : (args[i] ?? "") });
          }
          break;
        }
      }
      continue;
    }
    operands.push({ text: arg, word: arg });
  }
  if (!explicit && !fromFile && operands[0]) scripts.push(operands[0]);
  return scripts.flatMap(({ text, word }) => {
    const runs = sedRuns(text);
    // A script the shell filled in isn't all written out: what it runs is only known when it runs.
    const dynamic = expands(cmd, word);
    if (runs.length === 0) return dynamic ? [line("", true)] : [];
    return runs.map((run) => line(run.text, run.dynamic || dynamic));
  });
}

/** What a search runs on what it finds, with each folder it searches in place of `{}`. */
function searchScripts(cmd: SimpleCommand, bin: string, args: string[]): InlineScript[] {
  const search = bin === "find" ? readFind(args) : readFd(args);
  const roots = (search.roots.length > 0 ? search.roots : ["."]).slice(0, MAX_PLACES);
  return search.runs.flatMap((run) => placed(cmd, run, roots, bin === "fd"));
}

/** `words` run on each of `places`: in place of `{}`, or (`append`) after them when it has none. */
function placed(
  cmd: SimpleCommand,
  words: string[],
  places: string[],
  append: boolean,
): InlineScript[] {
  if (words.length === 0) return [];
  if (!words.some((w) => w.includes("{}"))) {
    return [ran(cmd, append ? [...words, ...places] : words)];
  }
  // With nothing known to run it on, it is judged as written.
  return (places.length > 0 ? places : ["{}"]).map((place) =>
    ran(
      cmd,
      words.map((w) => w.split("{}").join(place)),
    ),
  );
}

/** Programs that run a tool from a package: every word after them, or after a subcommand. */
const RUNNERS: Record<string, readonly string[] | null> = {
  npx: null,
  pnpx: null,
  bunx: null,
  uvx: null,
  pnpm: ["exec", "dlx"],
  npm: ["exec", "x"],
  yarn: ["dlx", "exec"],
  bun: ["x"],
  uv: ["run"],
  pipx: ["run"],
  poetry: ["run"],
  pdm: ["run"],
};

/**
 * The tool a package runner starts, with its arguments: the words from the first that isn't an
 * option. An option's value may come first (`npx -p pkg tool`), so the next two words are tried
 * as the tool as well. `npx -c '…'` runs a command line.
 */
function runnerScripts(cmd: SimpleCommand, bin: string, args: string[]): InlineScript[] {
  if (!Object.hasOwn(RUNNERS, bin)) return [];
  const subs = RUNNERS[bin];
  const at = subs ? args.findIndex((a) => subs.includes(a)) : -1;
  if (subs && at < 0) return [];
  const rest = args.slice(at + 1);
  const out: InlineScript[] = [];
  const call = rest.findIndex((a) => a === "-c" || a === "--call");
  const called = call >= 0 && (bin === "npx" || bin === "npm") ? rest[call + 1] : undefined;
  if (called) out.push(line(called, expands(cmd, called)));
  let tried = 0;
  for (const [k, word] of rest.entries()) {
    if (word.startsWith("-") || tried >= 3) continue;
    tried += 1;
    // `npx rimraf@5 x` runs `rimraf`.
    out.push(ran(cmd, [word.replace(/(?<=.)@[^/]*$/, ""), ...rest.slice(k + 1)]));
  }
  return out;
}

/** Tools that delete or write the files they are given, which a package manager runs by name. */
const FILE_TOOLS = new Set(["rimraf", "del", "del-cli", "cpy", "cpx", "shx"]);
/**
 * Shells, interpreters and the tools that run a command with variables set, which a package
 * manager also runs by name (`pnpm node -e …`, `yarn sh -c …`, `pnpm cross-env A=1 rimraf x`).
 */
const RUNS_GIVEN =
  /^(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell|cmd|node|nodejs|deno|tsx|ts-node|perl|ruby|php|(?:python|pypy)[\d.]*|py|cross-env(?:-shell)?|dotenv)$/;

/**
 * Package managers that run a script, or else a package's tool, by name: bare (`pnpm rimraf x`,
 * `yarn rimraf x`, `bun rimraf x`) or with `run` (`npm run` only then), and their options that take
 * a value.
 */
const BY_NAME: Record<string, { bare: boolean; valued: readonly string[] }> = {
  pnpm: { bare: true, valued: ["--filter", "-F", "-C", "--dir", "--reporter"] },
  yarn: { bare: true, valued: ["--cwd"] },
  bun: { bare: true, valued: ["--cwd", "--filter", "-F"] },
  npm: { bare: false, valued: ["--prefix", "-w", "--workspace"] },
};

/**
 * The tool a package manager runs by name, with its arguments, when it is one that deletes or
 * writes files (`FILE_TOOLS`) or runs what it is handed (`RUNS_GIVEN`). Any other name
 * (`pnpm build`) runs a script of the project's manifest, or a command of the manager itself, so
 * it is left alone.
 */
function byName(cmd: SimpleCommand, bin: string, args: string[]): InlineScript[] {
  const spec = BY_NAME[bin];
  if (!spec) return [];
  let run = false;
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg.startsWith("-")) {
      if (spec.valued.includes(arg)) i += 1;
    } else if (!run && (arg === "run" || arg === "run-script")) run = true;
    // `yarn workspace <name> <command>`.
    else if (!run && bin === "yarn" && arg === "workspace") i += 1;
    else break;
  }
  const tool = args[i]?.toLowerCase();
  if ((!run && !spec.bare) || tool === undefined) return [];
  if (!FILE_TOOLS.has(tool) && !RUNS_GIVEN.test(tool)) return [];
  return [ran(cmd, [tool, ...args.slice(i + 1)])];
}

/** dotenv's options that take a value: a file, a variable, a cascade, a variable to print. */
const DOTENV_VALUED = new Set(["-e", "-v", "-c", "-p", "-f", "--file"]);

/**
 * What `dotenv` runs with the variables of the files it reads: `dotenv -e .env -- cmd`
 * (dotenv-cli), `dotenv -f .env run cmd` (python-dotenv). Its own words stay with it, so the files
 * it reads still count as read.
 */
function dotenvScripts(cmd: SimpleCommand, args: string[]): InlineScript[] {
  let i = 0;
  for (let sub = false; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") {
      i += 1;
      break;
    }
    if (!sub && arg === "run") sub = true;
    else if (!arg.startsWith("-")) break;
    else if (DOTENV_VALUED.has(arg)) i += 1;
  }
  return i < args.length ? [ran(cmd, args.slice(i))] : [];
}

/** GNU parallel's options that take the next word as their value. */
const PARALLEL_VALUED = new Set([
  ...["-j", "-P", "-S", "-a", "-d", "-E", "-I", "-C", "-n", "-N", "-L", "-l", "-s", "-J"],
  ...["--jobs", "--max-procs", "--sshlogin", "--arg-file", "--delimiter", "--eof", "--colsep"],
  ...["--joblog", "--results", "--res", "--tmpdir", "--workdir", "--wd", "--max-args"],
  ...["--max-lines", "--max-chars", "--timeout", "--delay", "--memfree", "--load", "--env"],
  ...["--basefile", "--bf", "--return", "--halt", "--retries", "--tagstring", "--block"],
  ...["--recstart", "--recend", "--ssh", "--sshdelay", "--limit", "--profile", "--filter"],
]);
/** The separators before parallel's arguments (`::: a b`) or the files that list them (`::::`). */
const PARALLEL_ARGS = /^::::?\+?$/;
/** Parallel's replacement strings: `{}`, `{.}`, `{/}`, `{//}`, `{/.}`, `{#}`, `{%}`, `{1}`. */
const REPLACEMENT = /\{[\d./#%]*\}/;

/**
 * What GNU parallel runs through a shell: its command (the words before the first `:::`), for
 * each argument given after `:::` or piped to it (`fed`), in place of its replacement strings or
 * after it. With no command, each argument is a command line. Arguments read from a file
 * (`::::`) or the terminal aren't known, so the command is judged as written.
 */
function parallelScripts(cmd: SimpleCommand, args: string[], fed: string[]): InlineScript[] {
  let i = 0;
  let mark: string | undefined;
  for (; i < args.length && args[i]?.startsWith("-"); i += 1) {
    if (args[i] === "-I") mark = args[i + 1];
    if (PARALLEL_VALUED.has(args[i] as string)) i += 1;
  }
  const end = args.findIndex((a, k) => k >= i && PARALLEL_ARGS.test(a));
  const words = args.slice(i, end < 0 ? args.length : end);
  const given: string[] = [];
  let listed = true;
  for (const arg of end < 0 ? [] : args.slice(end)) {
    if (PARALLEL_ARGS.test(arg)) listed = !arg.startsWith("::::");
    else if (listed) given.push(arg);
  }
  const places = (end < 0 ? fed : given).slice(0, MAX_PLACES);
  if (words.length === 0) return places.map((place) => line(place, expands(cmd, place)));
  const template = words.join(" ");
  const marked = REPLACEMENT.test(template) || (mark !== undefined && template.includes(mark));
  const all = new RegExp(REPLACEMENT.source, "g");
  return (places.length > 0 ? places : ["{}"]).map((place) => {
    const filled = template.replace(all, () => place);
    const text = marked ? (mark ? filled.split(mark).join(place) : filled) : `${template} ${place}`;
    return line(
      text,
      words.some((w) => expands(cmd, w)),
    );
  });
}

/** `[scriptblock]::Create(…)`, with the string it is given when that is written out. */
const SCRIPT_BLOCK = /\[scriptblock\]::Create\(\s*(?:'((?:[^']|'')*)'|"((?:[^"`]|`.)*)")?/gi;

function scriptBlocks(cmd: SimpleCommand): InlineScript[] {
  const out: InlineScript[] = [];
  for (const word of cmd.words) {
    for (const match of word.matchAll(SCRIPT_BLOCK)) {
      const text = match[1]?.replace(/''/g, "'") ?? match[2];
      const dynamic = text === undefined || (match[2] !== undefined && /[$`]/.test(text));
      out.push({ text: text ?? "", dialect: "powershell", dynamic });
    }
  }
  return out;
}

/**
 * The command lines the tool `bin` of `cmd` runs, given the words after it. `feed`: the pipe
 * `cmd` reads, whose paths `xargs` hands the command it runs.
 */
export function toolScripts(
  cmd: SimpleCommand,
  bin: string,
  args: string[],
  ctx: DeleteContext,
  feed: Feed,
): InlineScript[] {
  const blocks = scriptBlocks(cmd);
  if (bin === "git") return [...blocks, ...gitScripts(cmd, args)];
  if (/^[gmn]?awk$/.test(bin)) return [...blocks, ...awkScripts(args)];
  if (bin === "sed") return [...blocks, ...sedScripts(cmd, args)];
  if (bin === "find" || bin === "fd") return [...blocks, ...searchScripts(cmd, bin, args)];
  if (bin === "xargs" || bin === "parallel") {
    const fed = feed.source ? listedPaths(feed.source, ctx).slice(0, MAX_PLACES) : [];
    if (bin === "parallel") return [...blocks, ...parallelScripts(cmd, args, fed)];
    return [...blocks, ...placed(cmd, xargsCommand(args), fed, true)];
  }
  if (bin === "dotenv") return [...blocks, ...dotenvScripts(cmd, args)];
  if (bin === "trap") {
    // `trap -l` and `trap -p` only list; `trap - EXIT` and `trap '' INT` run nothing.
    const [action, ...signals] = args[0] === "--" ? args.slice(1) : args;
    const runs = action && !/^-[lp]?$/.test(action) && signals.length > 0;
    return runs ? [...blocks, line(action, expands(cmd, action))] : blocks;
  }
  if (bin === "alias") {
    const bodies = args.flatMap((a) => /^[^=\s]+=(.+)$/s.exec(a)?.[1] ?? []);
    return [...blocks, ...bodies.map((body) => line(body))];
  }
  const runner = binName(bin);
  return [...blocks, ...runnerScripts(cmd, runner, args), ...byName(cmd, runner, args)];
}
