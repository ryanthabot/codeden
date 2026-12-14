/**
 * Session benchmark (#7): memory, CPU, start time and API response with a growing number of
 * sessions. Run it on the machine you care about, before and after a change:
 *
 *   pnpm perf                       # 5, 15 and 30 sessions
 *   pnpm perf -- --sessions 5,15     # fewer points, a quick check
 *   pnpm --silent perf -- --json    # one JSON document, to diff two runs (silent: no pnpm banner)
 *
 * It starts the real server and runner with the Fake provider and one temporary git project
 * (the test harness's setup), so it measures CodeDen's own bookkeeping and process overhead,
 * not a model: session start, the UI's API endpoints, and the memory the server and runner hold
 * per session. Numbers are medians over repeated calls; RSS is the working set right after the
 * sessions started. Machine info is printed with them, since they only compare on one machine.
 *
 * Manual, not part of `pnpm test`: 30 sessions take a couple of minutes.
 */
import { execFileSync } from "node:child_process";
import os from "node:os";
import { readLiveRunnerLock } from "../src";
import { NoopUtilityService } from "../src/services/utility";
import { startHarness } from "../test/support/harness";

interface Point {
  sessions: number;
  /** The sessions this point started, in ms. */
  start: { medianMs: number; maxMs: number };
  memory: { serverBytes: number; runnerBytes: number | null };
  /** Server CPU for one fixed workload: 10 list + 10 snapshot requests. */
  cpu: { userMs: number; systemMs: number; wallMs: number; requests: number };
  response: { sessionsMs: number; detailMs: number; snapshotMs: number; factoryMs: number };
}

interface Report {
  machine: {
    platform: string;
    release: string;
    cores: number;
    totalMemoryBytes: number;
    node: string;
  };
  points: Point[];
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : (args[at + 1] ?? fallback);
};

const counts = option("sessions", "5,15,30")
  .split(",")
  .map((n) => Number(n.trim()))
  .filter((n) => Number.isInteger(n) && n > 0)
  .sort((a, b) => a - b);
if (counts.length === 0)
  throw new Error("--sessions needs at least one positive number, e.g. 5,15,30");
const JSON_OUT = flag("json");

const median = (values: number[]): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
};

async function latency(fn: () => Promise<unknown>, runs: number): Promise<number> {
  // One warm-up call: the first request pays for lazy setup, not for load.
  await fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    times.push(performance.now() - t);
  }
  return median(times);
}

/** Working set of another process, in bytes (this machine's process tools; null if gone). */
function processRss(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell",
        ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`],
        { encoding: "utf8", windowsHide: true },
      );
      const n = Number(out.trim());
      return Number.isFinite(n) ? n : null;
    }
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" });
    const n = Number(out.trim());
    return Number.isFinite(n) ? n * 1024 : null;
  } catch {
    return null;
  }
}

const mb = (bytes: number | null): string =>
  bytes === null ? "?" : `${(bytes / 1024 / 1024).toFixed(0)} MB`;
const s = (ms: number): string =>
  ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms.toFixed(0)} ms`;

const h = await startHarness({
  // No model calls for titles or follow-ups: this measures the server, not a provider.
  utility: new NoopUtilityService(),
  // The human output is the report; the server's own lines would mix into the JSON.
  ...(JSON_OUT ? { log: () => {} } : {}),
});

try {
  const runnerPid = readLiveRunnerLock(h.server.paths.runnerLock)?.pid;
  const machine: Report["machine"] = {
    platform: process.platform,
    release: os.release(),
    cores: os.availableParallelism(),
    totalMemoryBytes: os.totalmem(),
    node: process.version,
  };
  if (!JSON_OUT) {
    console.log(
      `CodeDen session benchmark: ${machine.cores} cores, ${(machine.totalMemoryBytes / 1024 ** 3).toFixed(1)} GB, ${machine.platform} ${machine.release}, node ${machine.node}`,
    );
  }
  const points: Point[] = [];
  let started = 0;
  for (const sessions of counts) {
    const times: number[] = [];
    for (let i = started; i < sessions; i++) {
      const t = performance.now();
      await h.startFakeSession(`benchmark session ${i}`);
      times.push(performance.now() - t);
    }
    started = Math.max(started, sessions);

    // One fixed workload for CPU: the two endpoints the app hits most.
    const list = () => h.api("GET", "/sessions");
    const snapshot = () => h.api("GET", "/snapshot");
    const cpu0 = process.cpuUsage();
    const wall0 = performance.now();
    for (let i = 0; i < 10; i++) await list();
    for (let i = 0; i < 10; i++) await snapshot();
    const cpu = process.cpuUsage(cpu0);
    const wallMs = performance.now() - wall0;

    const ids = (await list()).body as { id: string }[];
    const newest = ids[0]?.id ?? "";
    const point: Point = {
      sessions,
      start: { medianMs: median(times), maxMs: Math.max(...times) },
      memory: {
        serverBytes: process.memoryUsage().rss,
        runnerBytes: runnerPid ? processRss(runnerPid) : null,
      },
      cpu: {
        userMs: cpu.user / 1000,
        systemMs: cpu.system / 1000,
        wallMs,
        requests: 20,
      },
      response: {
        sessionsMs: await latency(list, 20),
        detailMs: await latency(() => h.api("GET", `/sessions/${newest}`), 20),
        snapshotMs: await latency(snapshot, 10),
        factoryMs: await latency(() => h.api("GET", `/projects/${h.projectId}/factory`), 10),
      },
    };
    points.push(point);
    if (!JSON_OUT) {
      console.log(
        [
          `${String(sessions).padStart(2)} sessions`,
          `start ${s(point.start.medianMs)} median, ${s(point.start.maxMs)} max`,
          `server ${mb(point.memory.serverBytes)}`,
          `runner ${mb(point.memory.runnerBytes)}`,
          `CPU ${(point.cpu.userMs + point.cpu.systemMs).toFixed(0)} ms for ${point.cpu.requests} requests`,
          `response: sessions ${point.response.sessionsMs.toFixed(1)} ms`,
          `detail ${point.response.detailMs.toFixed(1)} ms`,
          `snapshot ${point.response.snapshotMs.toFixed(1)} ms`,
          `factory ${point.response.factoryMs.toFixed(1)} ms`,
        ].join(" · "),
      );
    }
  }
  if (JSON_OUT) console.log(JSON.stringify({ machine, points }, null, 2));
} finally {
  await h.close();
}
