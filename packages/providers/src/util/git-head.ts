import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * The root of the repository `dir` is in, as `git rev-parse --show-toplevel` prints it with no
 * `GIT_DIR` or `GIT_WORK_TREE` set: the nearest folder up from `dir` (itself included) holding a
 * `.git` folder or file. Undefined when there is none, or the `.git` file there points nowhere
 * (git then fails and prints nothing). Reads the disk only; never runs git.
 */
export function gitTopLevel(dir: string): string | undefined {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const marker = path.join(at, ".git");
    if (existsSync(marker)) {
      try {
        if (statSync(marker).isDirectory()) return at;
        return /^gitdir:\s*\S/m.test(readFileSync(marker, "utf8")) ? at : undefined;
      } catch {
        return undefined;
      }
    }
    if (path.dirname(at) === at) return undefined;
  }
}

/**
 * The git directory of the checkout at `dir` (its `.git` folder, or the `gitdir:` a worktree's
 * `.git` file points to) and the common directory it shares with the repository (a worktree's
 * `commondir`, where the config lives). Undefined when `dir` is not a repository root.
 */
function gitDirs(dir: string): { gitDir: string; commonDir: string } | undefined {
  try {
    const marker = path.join(dir, ".git");
    let gitDir = marker;
    if (statSync(marker).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, "utf8"))?.[1]?.trim();
      if (!pointer) return undefined;
      gitDir = path.resolve(dir, pointer);
    }
    let commonDir = gitDir;
    try {
      const common = readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
      if (common) commonDir = path.resolve(gitDir, common);
    } catch {
      // A plain checkout has no commondir; its git directory is the common one.
    }
    return { gitDir, commonDir };
  } catch {
    return undefined;
  }
}

/**
 * The branch checked out in the repository at `dir` (its `.git` folder, or the `gitdir:` a
 * worktree's `.git` file points to), read straight from `HEAD`. Undefined when detached, when
 * `dir` is not a repository root, or on any error. Reads files only; never runs git.
 */
export function currentGitBranch(dir: string): string | undefined {
  const dirs = gitDirs(dir);
  if (!dirs) return undefined;
  try {
    const head = readFileSync(path.join(dirs.gitDir, "HEAD"), "utf8").trim();
    return /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The branch `branch` tracks in the repository at `dir` (what `git branch -u` sets and a bare
 * `git push` follows), read from the branch's `merge` in the config on disk. Undefined when it
 * tracks none (or several), when `dir` is not a repository root, or on any error. Reads files
 * only; never runs git.
 */
export function upstreamGitBranch(dir: string, branch: string): string | undefined {
  const dirs = gitDirs(dir);
  if (!dirs) return undefined;
  let config: string;
  try {
    config = readFileSync(path.join(dirs.commonDir, "config"), "utf8");
  } catch {
    return undefined;
  }
  const merges = configEntries(config)
    .filter((e) => e.section === "branch" && e.subsection === branch && e.key === "merge")
    .map((e) => e.value);
  if (merges.length !== 1) return undefined;
  return /^refs\/heads\/(.+)$/.exec(merges[0] as string)?.[1];
}

interface ConfigEntry {
  section: string;
  subsection?: string;
  key: string;
  value: string;
}

/**
 * The entries of a git config file (`[section "subsection"]` then `key = value` lines), enough to
 * read branch settings: sections and keys case-fold, subsections keep their case, `#`/`;` start a
 * comment outside quotes, and quoted values unescape like git's own parser.
 */
function configEntries(text: string): ConfigEntry[] {
  const entries: ConfigEntry[] = [];
  let section: { name: string; subsection?: string } | undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const header = /^\[([^\]]*)\]/.exec(trimmed);
    if (header) {
      const inner = (header[1] as string).trim();
      const space = inner.search(/\s/);
      const head = space < 0 ? inner : inner.slice(0, space);
      const rest = space < 0 ? undefined : inner.slice(space).trim();
      section = {
        name: (head.split(".")[0] as string).toLowerCase(),
        // `[branch.x]` is the old form: the subsection is everything after the first dot.
        subsection:
          rest !== undefined
            ? unquote(rest)
            : head.includes(".")
              ? head.slice(head.indexOf(".") + 1)
              : undefined,
      };
      continue;
    }
    if (!section) continue;
    const eq = trimmed.indexOf("=");
    const key = (eq < 0 ? trimmed : trimmed.slice(0, eq)).trim().toLowerCase();
    entries.push({
      section: section.name,
      subsection: section.subsection,
      key,
      value: eq < 0 ? "true" : configValue(trimmed.slice(eq + 1)),
    });
  }
  return entries;
}

/** A config value: quotes group, backslash escapes, and an unquoted `#`/`;` ends it. */
function configValue(text: string): string {
  let out = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (char === "\\") {
      const next = text[++i];
      if (next === undefined) break;
      out += next === "n" ? "\n" : next === "t" ? "\t" : next === "b" ? "\b" : next;
      continue;
    }
    if (!quoted && (char === "#" || char === ";")) break;
    out += char;
  }
  return out.trim();
}

/** A quoted config word (a subsection name), with git's escapes. */
function unquote(text: string): string {
  const quoted = /^"(.*)"$/.exec(text);
  if (!quoted) return text;
  return (quoted[1] as string).replace(/\\(.)/g, "$1");
}
