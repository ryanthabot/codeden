import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { RunnerEvent } from "@codeden/contracts";
import { powershell } from "@codeden/providers";
import { describe, expect, it } from "vitest";
import { executeCommand, type RunnerCore } from "../src/commands";
import type { ProcessSupervisor } from "../src/process/supervisor";
import { TerminalHost } from "../src/pty/terminal-host";
import type { SessionHost } from "../src/session-host";

const exec = promisify(execFile);

/**
 * `conhost.exe` processes whose parent is this process: ConPTY starts one per
 * terminal and keeps it alive as long as the pty's pseudoconsole handle is open.
 */
async function conhostChildren(): Promise<number[]> {
  const { stdout } = await exec(
    powershell(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "Name='conhost.exe'" | Where-Object { $_.ParentProcessId -eq ${process.pid} } | ForEach-Object { $_.ProcessId }`,
    ],
    { windowsHide: true },
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const same = (a: number[], b: number[]) => {
  const sorted = [...a].sort();
  const expected = [...b].sort();
  return sorted.length === expected.length && sorted.every((pid, i) => pid === expected[i]);
};

/** A terminal host whose supervisor does nothing: ptys are real, tracking is not. */
function makeTerminals(
  supervisor: Partial<ProcessSupervisor> = {},
  events: RunnerEvent[] = [],
): TerminalHost {
  return new TerminalHost({
    supervisor: {
      adopt: () => undefined,
      release: () => undefined,
      list: () => [],
      ...supervisor,
    } as unknown as ProcessSupervisor,
    emit: (event) => events.push(event),
    stream: () => undefined,
  });
}

/** The parts of the runner `executeCommand` reads for `pty.open` and `session.stop`. */
function makeCore(terminals: TerminalHost, cwd: string): RunnerCore {
  return {
    home: mkdtempSync(join(tmpdir(), "codeden-home-")),
    terminals,
    supervisor: { list: () => [] },
    host: {
      stop: async () => undefined,
      cwds: () => new Map([["session-1", cwd]]),
    } as unknown as SessionHost,
    browser: { closeSession: async () => undefined },
    checks: { cancel: () => false },
    isDraining: () => false,
    log: () => undefined,
    emit: () => undefined,
  } as unknown as RunnerCore;
}

const shell = process.env.COMSPEC ?? "cmd.exe";

describe.skipIf(process.platform !== "win32")("terminal pty lifecycle (#292)", () => {
  it("releases each terminal's conpty process once its shell exits", async () => {
    const events: RunnerEvent[] = [];
    const terminals = makeTerminals({}, events);
    const cwd = mkdtempSync(join(tmpdir(), "codeden-pty-"));
    const exited = (ptyId: string) =>
      events.some((event) => event.kind === "pty.exited" && event.ptyId === ptyId);
    const before = await conhostChildren();
    for (let i = 0; i < 3; i++) {
      const ptyId = `pty-${i}`;
      terminals.open({
        name: "pty.open",
        ptyId,
        cwd,
        cols: 80,
        rows: 24,
        shell,
        args: ["/d", "/c", "exit"],
      });
      // The terminal's ConPTY process exists while it runs.
      expect((await conhostChildren()).length).toBeGreaterThan(before.length);
      await waitFor(async () => exited(ptyId), 15_000, `${ptyId} to exit`);
    }
    await waitFor(
      async () => same(await conhostChildren(), before),
      15_000,
      "the exited terminals' conpty processes to end",
    );
  }, 60_000);

  it("disposes a session's terminals when the session stops", async () => {
    const terminals = makeTerminals();
    const cwd = mkdtempSync(join(tmpdir(), "codeden-pty-"));
    const core = makeCore(terminals, cwd);
    const before = await conhostChildren();
    await executeCommand(core, {
      name: "pty.open",
      ptyId: "pty-session",
      sessionId: "session-1",
      cwd,
      cols: 80,
      rows: 24,
      shell,
    });
    expect((await conhostChildren()).length).toBeGreaterThan(before.length);
    await executeCommand(core, { name: "session.stop", sessionId: "session-1" });
    expect(terminals.ids()).toEqual([]);
    await waitFor(
      async () => same(await conhostChildren(), before),
      15_000,
      "the stopped session's conpty process to end",
    );
  }, 60_000);
});
