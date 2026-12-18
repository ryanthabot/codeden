import { binName, DISCARD, joinScriptBlocks, unwrap } from "./command-words";
import { type ItemWrites, PARAM, readParams, SWITCHES, valuesOf } from "./item-writes";
import { isTempRoot, type PathContext } from "./paths";
import { ghGroupAndVerb } from "./read-only-tools";
import { type SimpleCommand, wordPaths } from "./shell";

/**
 * Where a download saves its file, for the outside-the-worktree check (`classifyWrite`, §11.2).
 *
 * PowerShell (#547), judged as `Set-Content` is: `Invoke-WebRequest` and `Invoke-RestMethod`
 * (`iwr`, `irm`, and Windows PowerShell's `curl` and `wget` aliases) with `-OutFile` or a prefix
 * of it (`-OutF`), and `Start-BitsTransfer`'s `-Destination`, named or its second positional word
 * (the first when `-Source` is named). A URL is not a path: an upload's destination
 * (`Start-BitsTransfer -TransferType Upload`) writes nothing here. Fetching itself is judged as
 * before.
 *
 * `gh release download` and `gh run download` (#185) write the files they fetch into `--dir`
 * (`-D`, default the current folder) or, for a single release asset, `--output` (`-O`; `-` is
 * standard output). They only read GitHub, so the gh rules do not judge them as changing
 * anything; where they write is judged here, as `unzip -d` is.
 */

const WEB_REQUESTS = new Set([
  "invoke-webrequest",
  "iwr",
  "invoke-restmethod",
  "irm",
  "curl",
  "wget",
]);
const BITS = "start-bitstransfer";
/** `Start-BitsTransfer`'s switch parameters, which take no value. */
const BITS_SWITCHES = [...SWITCHES, "asynchronous", "suspended", "dynamic"];
/** A URL (`https://…`, `ftp://…`), which names no file here. */
const WEB_ADDRESS = /^[a-z][\w+.-]*:\/\//i;

/**
 * The files `cmd` saves a download to when it is one of the download cmdlets. Saved into a temp
 * folder itself (`Start-BitsTransfer <url> $env:TEMP`), the file is named after the URL, as a copy
 * into temp is judged by the names it copies (a secrets file there asks).
 */
export function downloadWrites(cmd: SimpleCommand, ctx: PathContext): ItemWrites {
  const { tokens } = unwrap(cmd.words);
  const bin = binName(tokens[0]);
  if (bin === "gh") return ghDownloadWrites(cmd, tokens.slice(1));
  const args = joinScriptBlocks(tokens.slice(1));
  const values = WEB_REQUESTS.has(bin) ? outFiles(args) : bin === BITS ? destinations(args) : [];
  const name = urlName(args.find((a) => WEB_ADDRESS.test(a)));
  const targets = values
    .flatMap((v) => wordPaths(cmd, v))
    .filter((p) => !WEB_ADDRESS.test(p))
    .map((p) => (name && isTempRoot(p, ctx) ? `${p.replace(/[\\/]+$/, "")}/${name}` : p));
  // The words naming them, for the secrets check, which they don't read: `-OutFile:x` too.
  const words = args.filter((a) => values.some((v) => a === v || a.endsWith(`:${v}`)));
  return { targets, words };
}

/**
 * The long options of `gh release download` and `gh run download` that take a value (pflag: the
 * next word, or the rest of the word after `=`).
 */
const GH_VALUED_LONG = new Set(["archive", "dir", "output", "pattern", "name", "repo", "hostname"]);
/** Their value-taking shorthands (`-O` is release download's; a run download refuses it). */
const GH_VALUED_SHORT = "ADOnpR";

/**
 * Where `gh release download` and `gh run download` save their files: the folder of `--dir`
 * (`-D`, default `.`), or the file of `--output` (`-O`, which release download uses for one
 * asset; `-` writes to standard output instead).
 */
function ghDownloadWrites(cmd: SimpleCommand, args: string[]): ItemWrites {
  const { group, verb } = ghGroupAndVerb(args.map((a) => a.toLowerCase()));
  if (verb !== "download" || (group !== "release" && group !== "run")) {
    return { targets: [], words: [] };
  }
  const release = group === "release";
  let dir: { value: string; word: string } | undefined;
  let output: { value: string; word: string } | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    // After `--` every word is an operand (a tag or run id), never a flag.
    if (arg === "--") break;
    if (arg.startsWith("--")) {
      const at = arg.indexOf("=");
      const name = arg.slice(2, at < 0 ? undefined : at).toLowerCase();
      if (!GH_VALUED_LONG.has(name)) continue;
      const value = at < 0 ? args[i + 1] : arg.slice(at + 1);
      if (at < 0) i += 1;
      if (value === undefined) continue;
      if (name === "dir") dir = { value, word: at < 0 ? value : arg };
      else if (name === "output" && release) output = { value, word: at < 0 ? value : arg };
      continue;
    }
    if (!/^-[^-]/.test(arg)) continue;
    // pflag reads a cluster left to right: the first value-taking letter takes the rest of the
    // word (`-Ddist`) or the next one (`-D dist`), and the letters after it are its value.
    for (let k = 1; k < arg.length; k += 1) {
      const letter = arg[k] as string;
      if (!GH_VALUED_SHORT.includes(letter)) continue;
      const rest = arg.slice(k + 1).replace(/^=/, "");
      const value = rest || args[i + 1];
      if (!rest) i += 1;
      if (value === undefined) break;
      const word = rest ? arg : value;
      if (letter === "D") dir = { value, word };
      else if (letter === "O" && release) output = { value, word };
      break;
    }
  }
  // The asset names come from GitHub, so only the folder (or the one output file) is judged.
  const target = output?.value ?? dir?.value ?? ".";
  if (target === "" || target === "-" || DISCARD.test(target)) return { targets: [], words: [] };
  const word = output?.word ?? dir?.word ?? target;
  return { targets: wordPaths(cmd, target), words: [word] };
}

/** The file name at the end of a URL's path (`https://x/a.zip?v=1` -> `a.zip`), if any. */
function urlName(url: string | undefined): string | undefined {
  const path = url?.replace(/[?#].*$/, "").replace(WEB_ADDRESS, "");
  const name = path?.includes("/") ? path.split("/").pop() : undefined;
  return name || undefined;
}

/** The values of `-OutFile` (or a prefix of it, which PowerShell accepts when unambiguous). */
function outFiles(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const param = PARAM.exec(args[i] as string);
    const name = param?.[1]?.toLowerCase() ?? "";
    if (name.length < 2 || !"outfile".startsWith(name)) continue;
    const value = param?.[2] ?? args[i + 1];
    if (value !== undefined) out.push(value);
  }
  return out;
}

/** `Start-BitsTransfer`'s destinations: `-Destination`, or the positional word after the source. */
function destinations(args: string[]): string[] {
  const { named, positional } = readParams(args, BITS_SWITCHES);
  const given = valuesOf(named, "destination");
  if (given.length) return given;
  const at = positional[valuesOf(named, "source").length ? 0 : 1];
  return at === undefined ? [] : [at];
}
