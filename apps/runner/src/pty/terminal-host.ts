import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  RunnerCommandOf,
  RunnerCommandResult,
  RunnerEvent,
  RunnerStream,
} from "@codeden/contracts";
import { defaultShell } from "@codeden/providers";
import type * as NodePty from "node-pty";
import { CommandError } from "../errors";
import { cwdMissing } from "../git/exec";
import { childEnv } from "../process/env";
import type { ProcessSupervisor } from "../process/supervisor";
import { killProcess, killTree } from "../process/tree";
import { isInside } from "../util/paths";
import { consoleHosts } from "./console-hosts";
import { Scrollback } from "./scrollback";

type PtyModule = typeof NodePty;

let cached: PtyModule | null | undefined;

/** Load node-pty once; `null` when its native module is unavailable on this machine. */
export function loadPty(): PtyModule | null {
  if (cached !== undefined) return cached;
  try {
    const require = createRequire(import.meta.url);
    ensureSpawnHelperExecutable(require);
    cached = require("node-pty") as PtyModule;
  } catch {
    cached = null;
  }
  return cached;
}

/**
 * On macOS and Linux node-pty forks through a small `spawn-helper` binary next to its native
 * module. Package managers do not always keep its executable bit when they extract the
 * prebuilt tarball, and every terminal then fails with "posix_spawnp failed". Restore it.
 */
function ensureSpawnHelperExecutable(require: NodeJS.Require): void {
  if (process.platform === "win32") return;
  let root: string;
  try {
    root = dirname(require.resolve("node-pty/package.json"));
  } catch {
    return;
  }
  const dirs = ["build/Release", "build/Debug", `prebuilds/${process.platform}-${process.arch}`];
  for (const dir of dirs) {
    const helper = join(root, dir, "spawn-helper");
    if (!existsSync(helper)) continue;
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      try {
        chmodSync(helper, 0o755);
      } catch {
        // read-only install; node-pty reports the spawn failure itself
      }
    }
  }
}

/** Default interactive shell for this platform (shared with the server's setup commands). */
export { defaultShell };

interface Terminal {
  pty: NodePty.IPty;
  pid: number;
  /** The session this terminal was opened for, when the server named one. */
  sessionId?: string;
  /** The ConPTY host process started with this pty (Windows), once claimed. */
  hostPid?: number;
  /** Resolves with the host's pid, or undefined when the pty has none (winpty, timeout). */
  hostClaim?: Promise<number | undefined>;
  /** Its native resources were freed (it has exited, or was closed). */
  released?: boolean;
  cwd: string;
  cols: number;
  rows: number;
  scrollback: Scrollback;
  exited: boolean;
  exitCode: number | null;
}

/** What node-pty's Windows terminal keeps its conout worker on (a pinned dependency). */
interface PtyInternals {
  _agent?: { _conoutSocketWorker?: { dispose: () => void } };
}

interface HostClaim {
  at: number;
  resolve: (pid: number | undefined) => void;
}

/** A conhost's start time may be a clock tick off the spawn time taken in Node. */
const HOST_CLOCK_SLACK_MS = 1_000;
/** How long a pty waits for its console host to show up before giving up (winpty has none). */
const HOST_WAIT_MS = 3_000;

/** A pty that could not start: the Windows quota exhaustion gets a message that names it. */
function spawnError(error: unknown): CommandError {
  const message = error instanceof Error ? error.message : String(error);
  if (/0x800700e8|2147942632|ERROR_NOT_ENOUGH_QUOTA|not enough quota/i.test(message)) {
    return new CommandError(
      "pty_quota",
      "Windows is out of console resources (ERROR_NOT_ENOUGH_QUOTA). Close terminals or restart CodeDen to release them. " +
        message,
    );
  }
  return new CommandError("pty_failed", `The terminal could not start: ${message}`);
}

export interface TerminalHostOptions {
  supervisor: ProcessSupervisor;
  emit: (event: RunnerEvent) => void;
  stream: (stream: RunnerStream) => void;
  maxLines?: number;
  maxChars?: number;
}

/**
 * node-pty terminals owned by the runner (§12.1), so they survive server restarts. Output
 * goes out on the ephemeral stream and into a bounded scrollback replayed on attach;
 * exits are journaled. ConPTY on Windows, forkpty elsewhere.
 *
 * A terminal's conpty resources are freed as soon as it is gone: when its shell exits, when
 * it is closed, or when its session stops. They are what Windows runs out of (desktop heap,
 * ERROR_NOT_ENOUGH_QUOTA) after long factory load if terminals are kept around.
 */
export class TerminalHost {
  private readonly terminals = new Map<string, Terminal>();
  /** Host pids given to a terminal, so one is never claimed twice. */
  private readonly assignedHosts = new Set<number>();
  /** Terminals waiting to be paired with the console host their spawn created. */
  private readonly hostClaims: HostClaim[] = [];
  private claiming = false;

  constructor(private readonly opts: TerminalHostOptions) {}

  get available(): boolean {
    return loadPty() !== null;
  }

  ids(): string[] {
    return [...this.terminals.keys()];
  }

  open(cmd: RunnerCommandOf<"pty.open">): RunnerCommandResult<"pty.open"> {
    const ptyModule = loadPty();
    if (!ptyModule) throw new CommandError("pty_unavailable", "node-pty is not available");
    if (this.terminals.has(cmd.ptyId)) {
      throw new CommandError("pty_exists", `Terminal ${cmd.ptyId} already exists`);
    }
    if (!existsSync(cmd.cwd)) throw cwdMissing(cmd.cwd);
    const at = Date.now();
    let pty: NodePty.IPty;
    try {
      pty = ptyModule.spawn(cmd.shell ?? defaultShell(), cmd.args ?? [], {
        name: "xterm-256color",
        cols: cmd.cols,
        rows: cmd.rows,
        cwd: cmd.cwd,
        env: childEnv({ TERM: "xterm-256color", COLORTERM: "truecolor", ...cmd.env }),
      });
    } catch (error) {
      throw spawnError(error);
    }
    const term: Terminal = {
      pty,
      pid: pty.pid,
      sessionId: cmd.sessionId,
      cwd: resolve(cmd.cwd),
      cols: cmd.cols,
      rows: cmd.rows,
      scrollback: new Scrollback(this.opts.maxLines, this.opts.maxChars),
      exited: false,
      exitCode: null,
    };
    this.terminals.set(cmd.ptyId, term);
    this.opts.supervisor.adopt({ pid: pty.pid, label: `pty ${cmd.ptyId}`, cwd: term.cwd });
    pty.onData((data) => {
      term.scrollback.append(data);
      this.opts.stream({ kind: "pty.output", ptyId: cmd.ptyId, data });
    });
    pty.onExit(({ exitCode }) => {
      term.exited = true;
      term.exitCode = exitCode;
      this.opts.supervisor.release(pty.pid);
      // Closed terminals were killed on purpose; only report exits of live ones.
      if (this.terminals.get(cmd.ptyId) !== term) return;
      this.opts.emit({ kind: "pty.exited", ptyId: cmd.ptyId, exitCode });
      this.terminals.delete(cmd.ptyId);
      this.release(term);
    });
    if (process.platform === "win32") {
      term.hostClaim = this.claimHost(at);
      void term.hostClaim.then((pid) => {
        if (pid === undefined) return;
        term.hostPid = pid;
        // It was freed before the claim finished.
        if (term.released) {
          killProcess(pid);
          this.assignedHosts.delete(pid);
        }
      });
    }
    return { pid: pty.pid };
  }

  input(ptyId: string, data: string): void {
    const term = this.get(ptyId);
    if (term.exited) throw new CommandError("pty_exited", `Terminal ${ptyId} has exited`);
    term.pty.write(data);
  }

  resize(ptyId: string, cols: number, rows: number): void {
    const term = this.get(ptyId);
    term.cols = cols;
    term.rows = rows;
    if (!term.exited) term.pty.resize(cols, rows);
  }

  attach(ptyId: string): RunnerCommandResult<"pty.attach"> {
    const term = this.get(ptyId);
    return {
      pid: term.pid,
      cols: term.cols,
      rows: term.rows,
      scrollback: term.scrollback.toString(),
      exited: term.exited,
      exitCode: term.exitCode,
    };
  }

  /** Kill the terminal's whole process tree, free its conpty, and forget it. */
  async close(ptyId: string): Promise<void> {
    const term = this.get(ptyId);
    this.terminals.delete(ptyId);
    this.opts.supervisor.release(term.pid);
    if (term.exited) {
      this.release(term);
      return;
    }
    // Kill the pty before its shell: node-pty closes the pseudoconsole while it still owns
    // it, which is what ends ConPTY's host. Killing the shell first drops that handle and
    // the host stays for the life of the runner.
    try {
      term.pty.kill();
    } catch {
      // already gone
    }
    await killTree(term.pid, 500);
    if (process.platform === "win32") this.release(term);
  }

  /** Close the terminals opened for a session (its own, not other sessions' or the home one). */
  async closeSession(sessionId: string): Promise<void> {
    const ids = [...this.terminals]
      .filter(([, term]) => term.sessionId === sessionId)
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.close(id).catch(() => undefined)));
  }

  /** Close terminals whose cwd is inside `dir` (before removing a worktree). */
  hasUnder(dir: string) {
    return [...this.terminals.values()].some((t) => isInside(dir, t.cwd));
  }
  async closeUnder(dir: string): Promise<void> {
    const ids = [...this.terminals.entries()]
      .filter(([, t]) => isInside(dir, t.cwd))
      .map(([id]) => id);
    await Promise.all(ids.map((id) => this.close(id)));
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.ids().map((id) => this.close(id).catch(() => undefined)));
  }

  /**
   * Free an exited terminal's native resources. node-pty drops its pty handle when the shell
   * exits, so kill() can no longer close the pseudoconsole: it would fork a console-list
   * helper against the dead pid instead (the helper spawn that fails with 0x800700E8 when
   * Windows is out of quota). The conout worker is disposed directly, ending its thread and
   * sockets, and the host process, a child of the runner, is ended by pid.
   */
  private release(term: Terminal): void {
    if (term.released) return;
    term.released = true;
    // Elsewhere node-pty closes its own fd when the shell exits, and kill() there
    // would signal whatever the shell left running.
    if (process.platform !== "win32") return;
    if (term.hostPid !== undefined) {
      killProcess(term.hostPid);
      this.assignedHosts.delete(term.hostPid);
    }
    const worker = (term.pty as unknown as PtyInternals)._agent?._conoutSocketWorker;
    if (worker) {
      worker.dispose();
      return;
    }
    try {
      term.pty.kill();
    } catch {
      // already gone
    }
  }

  /**
   * The console host the pty started at `at` created, claimed in spawn order: each pty starts
   * exactly one host, synchronously, so pairing the oldest unclaimed host with the oldest
   * waiting pty is exact. A pty without one (winpty, or a host that never appeared) resolves
   * undefined after HOST_WAIT_MS.
   */
  private claimHost(at: number): Promise<number | undefined> {
    const claim = new Promise<number | undefined>((resolveClaim) => {
      this.hostClaims.push({ at, resolve: resolveClaim });
    });
    if (!this.claiming) void this.claimHosts();
    return claim;
  }

  private async claimHosts(): Promise<void> {
    this.claiming = true;
    try {
      while (this.hostClaims.length > 0) {
        const first = this.hostClaims[0] as HostClaim;
        const nextAt = this.hostClaims[1]?.at ?? Number.POSITIVE_INFINITY;
        const hosts = await consoleHosts().catch(() => []);
        const fresh = hosts.filter(
          (host) =>
            !this.assignedHosts.has(host.pid) &&
            host.startedAt >= first.at - HOST_CLOCK_SLACK_MS &&
            host.startedAt < nextAt,
        );
        if (fresh.length === 0) {
          if (Date.now() - first.at >= HOST_WAIT_MS) this.hostClaims.shift()?.resolve(undefined);
          else await delay(100);
          continue;
        }
        for (const host of fresh) {
          const claim = this.hostClaims.shift();
          if (!claim) break;
          this.assignedHosts.add(host.pid);
          claim.resolve(host.pid);
        }
      }
    } finally {
      this.claiming = false;
    }
  }

  private get(ptyId: string): Terminal {
    const term = this.terminals.get(ptyId);
    if (!term) throw new CommandError("unknown_pty", `Terminal ${ptyId} not found`);
    return term;
  }
}
