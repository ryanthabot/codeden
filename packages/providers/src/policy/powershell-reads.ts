import { binName, DISCARD, unwrap } from "./command-words";
import { writingOptionDenial } from "./read-only-options";
import type { SimpleCommand } from "./shell";

/**
 * Read-only PowerShell (§11.2, #11): the cmdlets and aliases that only read, list, filter or
 * format, and the script blocks they are given. It is a second opinion beside the read-only
 * allowlist (`./read-only`), which stays strict: this one reads a script block's commands, so
 * `Get-ChildItem | Where-Object { $_.Length -gt 1MB }` only reads, while a block that runs or
 * writes anything does not. Used by the risk classifier to tell a read run outside the worktree
 * from a write there, and to ask for a block that can change something.
 */

/** Cmdlet aliases, by lower-cased name, and the cmdlet each stands for. */
const ALIASES: Record<string, string> = {
  cat: "get-content",
  gc: "get-content",
  type: "get-content",
  dir: "get-childitem",
  gci: "get-childitem",
  ls: "get-childitem",
  gi: "get-item",
  gl: "get-location",
  pwd: "get-location",
  sls: "select-string",
  measure: "measure-object",
  select: "select-object",
  "?": "where-object",
  where: "where-object",
  "%": "foreach-object",
  foreach: "foreach-object",
  group: "group-object",
  sort: "sort-object",
  compare: "compare-object",
  diff: "compare-object",
  gm: "get-member",
  gcm: "get-command",
  gps: "get-process",
  ps: "get-process",
  gsv: "get-service",
  gu: "get-unique",
  ipcsv: "import-csv",
  fl: "format-list",
  ft: "format-table",
  fw: "format-wide",
  rvpa: "resolve-path",
  help: "get-help",
  echo: "write-output",
};

/**
 * Cmdlets that only read, list, filter, format or print. None of them writes a file by itself;
 * `foreach-object` may run code in its arguments or block, which `powershellRead` checks.
 */
const READS = new Set([
  "get-content",
  "get-childitem",
  "get-item",
  "get-location",
  "get-date",
  "get-filehash",
  "get-member",
  "get-command",
  "get-help",
  "get-process",
  "get-service",
  "get-unique",
  "get-eventlog",
  "get-winevent",
  "get-itemproperty",
  "get-psdrive",
  "get-acl",
  "get-clipboard",
  "get-alias",
  "select-string",
  "select-object",
  "where-object",
  "foreach-object",
  "group-object",
  "sort-object",
  "measure-object",
  "compare-object",
  "convertfrom-json",
  "convertto-json",
  "import-csv",
  "test-path",
  "resolve-path",
  "split-path",
  "join-path",
  "write-output",
  "write-host",
  "out-string",
  "format-list",
  "format-table",
  "format-wide",
  "format-custom",
]);

/**
 * PowerShell keywords and statements that run nothing themselves: their blocks and the
 * commands in their parentheses are read on their own.
 */
const KEYWORDS = new Set([
  "if",
  "elseif",
  "else",
  "foreach",
  "for",
  "while",
  "do",
  "until",
  "switch",
  "default",
  "try",
  "catch",
  "finally",
  "trap",
  "function",
  "filter",
  "begin",
  "process",
  "end",
  "return",
  "throw",
  "break",
  "continue",
  "class",
  "enum",
  "in",
]);

/** A block's parameter list: `param($p)`, or `param` with `($p)` as the next word. */
const PARAM = /^param(?:\(.*\))?$/s;

/** The cmdlet a name reads with, or undefined when it is not a reading cmdlet or alias. */
export function readCmdlet(name: string): string | undefined {
  const bin = binName(name);
  const cmdlet = ALIASES[bin] ?? bin;
  return READS.has(cmdlet) ? cmdlet : undefined;
}

/**
 * How a simple command reads: `reads` when it only reads, `unsafe` when it is a reading cmdlet
 * (or an expression) that can also run or write something, `unknown` otherwise.
 */
export type PowerShellReading = "reads" | "unsafe" | "unknown";

/** A PowerShell variable with members and indexes: `$_`, `$env:PATH`, `$x[0].Name`. */
const VARIABLE = /^\$(?:\{[^}]*\}|[\w:?^$]+)(?:\.\$?\w+|\[[^\]]*\])*$/;
/** Operators of an expression, PowerShell's and symbols: `-match`, `-eq`, `+`, `..`. */
const OPERATOR =
  /^(?:-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split|join|is|isnot|as|and|or|xor|not|band|bor|bxor|shl|shr|f)|[+\-*/%!,]|\.\.|in)$/i;
/** A number, with PowerShell's multiplier suffix: `10`, `1.5`, `1MB`. */
const NUMBER = /^\d+(?:\.\d+)?(?:[a-z]+)?$/i;
/** ForEach-Object's `-MemberName` (and every abbreviation of it), which calls a method. */
const MEMBER_NAME =
  /^-(?:m|me|mem|memb|membe|member|membern|memberna|membernam|membername)(?::|$)/i;
/**
 * Methods that only change what is in memory or make a string: calling them writes nothing.
 * Any other method (`$_.Delete()`), or a call through a variable, is code that can.
 */
const SAFE_METHODS = new Set([
  "add",
  "addrange",
  "clear",
  "concat",
  "contains",
  "count",
  "distinct",
  "elementat",
  "equals",
  "except",
  "first",
  "gettype",
  "intersect",
  "join",
  "keys",
  "last",
  "min",
  "max",
  "padleft",
  "padright",
  "remove",
  "removeat",
  "replace",
  "reverse",
  "skip",
  "sort",
  "split",
  "startswith",
  "endswith",
  "substring",
  "sum",
  "take",
  "toarray",
  "tolist",
  "tolower",
  "tolowerinvariant",
  "tostring",
  "toupper",
  "toupperinvariant",
  "trim",
  "trimend",
  "trimstart",
  "union",
  "values",
]);

/** The method an expression's first word calls, if it calls one: `$list.Add(1)` is `add`. */
function calledMethod(word: string): string | undefined {
  return /\.([A-Za-z_]\w*)\s*\(/.exec(word)?.[1]?.toLowerCase();
}

/**
 * How a simple command reads in PowerShell terms, for the folder check: `reads` when it only
 * reads (a reading cmdlet with reading blocks, or an expression), `unsafe` when it is one that
 * can also run or write something, `unknown` when it isn't PowerShell's (the read-only allowlist
 * judges it then).
 */
export function powershellRead(cmd: SimpleCommand): PowerShellReading {
  const { tokens } = unwrap(cmd.words);
  const first = tokens[0];
  if (first === undefined) return "unknown";
  const bin = binName(first);
  // An expression statement (`$_.FullName`, `$_ -match 'x'`): PowerShell runs no command for it.
  if (first.startsWith("$")) return expressionReads(cmd) ? "reads" : "unsafe";
  // The right-hand side of an assignment that is a plain value (`$x = 1`, `$x = 'a'`) runs nothing.
  if (cmd.assigned && valueReads(tokens, cmd)) return "reads";
  const cmdlet = readCmdlet(bin);
  if (cmdlet === undefined) return "unknown";
  if (cmd.unparsed) return "unsafe";
  if (cmd.writes.some((target) => !DISCARD.test(target))) return "unsafe";
  if (writingOptionDenial(bin, tokens.slice(1))) return "unsafe";
  if (cmdlet === "foreach-object" && tokens.slice(1).some((arg) => MEMBER_NAME.test(arg))) {
    return "unsafe";
  }
  return blocksRead(cmd.blocks ?? []) ? "reads" : "unsafe";
}

/**
 * Why a PowerShell command runs code that can change something even where writes are allowed:
 * `ForEach-Object -MemberName` calls a method, a script block calls a method or runs a command
 * from a variable, and so does an expression with a method call. Ordinary commands and writes
 * are the other checks' to judge; undefined when there is none.
 */
export function powershellRunsCode(cmd: SimpleCommand): string | undefined {
  const { tokens } = unwrap(cmd.words);
  const first = tokens[0] ?? "";
  const bin = binName(first);
  const cmdlet = readCmdlet(bin);
  if (!first.startsWith("$") && cmdlet === undefined && bin !== "&" && bin !== ".")
    return undefined;
  if (cmdlet === "foreach-object" && tokens.slice(1).some((a) => MEMBER_NAME.test(a))) {
    return "Calls a PowerShell member as a command";
  }
  const call = callsCode(bin, tokens, cmd);
  if (call) return call;
  return blockCallsCode(cmd.blocks ?? [])
    ? "Runs a PowerShell script block that can change something"
    : undefined;
}

/** Why an expression or call operator here can run code, or undefined. */
function callsCode(bin: string, tokens: string[], cmd: SimpleCommand): string | undefined {
  if ((bin === "&" || bin === ".") && tokens[1]?.startsWith("$")) {
    return "Runs a command from a variable";
  }
  const first = tokens[0] ?? "";
  if (!first.startsWith("$") || expressionReads(cmd)) return undefined;
  // A method call or a substitution has parentheses; an odd operand alone is no code.
  if (cmd.nested.length > 0 || tokens.some((word) => /[(`]/.test(word))) {
    const method = calledMethod(first);
    if (method && SAFE_METHODS.has(method)) return undefined;
    return "Runs a PowerShell expression that can call a method";
  }
  return undefined;
}

/** True when a block runs code `callsCode` finds, in it or in a nested block. */
function blockCallsCode(blocks: readonly SimpleCommand[][]): boolean {
  return blocks.some((list) =>
    list.some((cmd) => {
      const head = cmd.words[0]?.toLowerCase() ?? "";
      if (KEYWORDS.has(head) || PARAM.test(head)) return blockCallsCode(cmd.blocks ?? []);
      const { tokens } = unwrap(cmd.words);
      const bin = binName(tokens[0]);
      if (callsCode(bin, tokens, cmd)) return true;
      if (
        readCmdlet(bin) === "foreach-object" &&
        tokens.slice(1).some((a) => MEMBER_NAME.test(a))
      ) {
        return true;
      }
      return blockCallsCode(cmd.blocks ?? []);
    }),
  );
}

/** True when every command of every block reads (`powershellRead` and keywords). */
function blocksRead(blocks: readonly SimpleCommand[][]): boolean {
  return blocks.every((list) => list.every(commandReads));
}

/**
 * True when one command inside a block runs nothing that can change something: a reading
 * cmdlet or expression, a keyword (its blocks and parentheses are read), or a parameter list.
 */
function commandReads(cmd: SimpleCommand): boolean {
  const head = cmd.words[0]?.toLowerCase() ?? "";
  if (KEYWORDS.has(head) || PARAM.test(head)) {
    return blocksRead(cmd.blocks ?? []) && cmd.nested.every((list) => list.every(commandReads));
  }
  if (powershellRead(cmd) !== "reads") return false;
  return cmd.nested.every((list) => list.every(commandReads));
}

/**
 * True when an expression statement only reads: a variable with members or indexes, then
 * operators and literal values (numbers, quoted strings, variables). A method call or a
 * substitution has parentheses, which the lexer keeps in the word, and is not read.
 */
function expressionReads(cmd: SimpleCommand): boolean {
  if (cmd.writes.some((target) => !DISCARD.test(target))) return false;
  if (cmd.nested.length > 0) return false;
  const { tokens } = unwrap(cmd.words);
  const first = tokens[0];
  if (first === undefined || !VARIABLE.test(first)) return false;
  const rest = tokens.slice(1);
  // A bare variable is just its value in PowerShell, but in a POSIX shell it names a command
  // to run (`$EDITOR x`): only a member, an index or an operator shows an expression.
  if (rest.length === 0 && !/[.[]/.test(first)) return false;
  return rest.every((word) => operandReads(word, cmd));
}

/** True when a word after an expression's first is an operator or a literal value. */
function operandReads(word: string, cmd: SimpleCommand): boolean {
  if (OPERATOR.test(word)) return true;
  if (VARIABLE.test(word)) return true;
  if (NUMBER.test(word)) return true;
  // Quoted text is data, whatever it says (`-match 'Remove-Item'`).
  if (cmd.quoted?.has(word)) return true;
  // A bare word after `in` may be a reading command (`foreach ($x in Get-ChildItem)`).
  return readCmdlet(word) !== undefined;
}

/** True when the words of an assignment are plain values, not a command it runs. */
function valueReads(tokens: readonly string[], cmd: SimpleCommand): boolean {
  const first = tokens[0];
  if (first === undefined) return true;
  if (!VARIABLE.test(first) && !NUMBER.test(first) && cmd.quoted?.has(first) !== true) {
    return false;
  }
  return tokens.every((word) => operandReads(word, cmd));
}
