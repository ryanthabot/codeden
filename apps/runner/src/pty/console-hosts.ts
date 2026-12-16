import { execFile } from "node:child_process";
import { powershell } from "@codeden/providers";

/** A ConPTY host process: `conhost.exe`, or `OpenConsole.exe` for the bundled conpty.dll. */
export interface ConsoleHost {
  pid: number;
  /** Creation time, ms since the epoch. */
  startedAt: number;
}

/**
 * The console host processes that are direct children of `parentPid`, oldest first.
 * A Windows pty starts one, and it lives until the pty's pseudoconsole is closed,
 * so ending it is what frees the terminal's console resources.
 */
export async function consoleHosts(parentPid = process.pid): Promise<ConsoleHost[]> {
  if (process.platform !== "win32") return [];
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='conhost.exe' OR Name='OpenConsole.exe'\" | " +
    `Where-Object { $_.ParentProcessId -eq ${parentPid} } | ` +
    'ForEach-Object { "$($_.ProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }';
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      powershell(),
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 30_000 },
      (error, output) => (error ? reject(error) : resolve(output)),
    );
  });
  return stdout
    .split(/\r?\n/)
    .flatMap((line) => {
      const [pid, startedAt] = line.trim().split(/\s+/).map(Number);
      return pid !== undefined &&
        startedAt !== undefined &&
        Number.isInteger(pid) &&
        pid > 0 &&
        Number.isFinite(startedAt)
        ? [{ pid, startedAt }]
        : [];
    })
    .sort((a, b) => a.startedAt - b.startedAt);
}
