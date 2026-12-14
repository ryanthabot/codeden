import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import type { GpuUsage, SystemUsage } from "@codeden/contracts";

/** A sample is reused this long, so many open windows cost one sample. */
const CACHE_MS = 2_000;
/** After the GPU tool is missing or fails, wait this long before asking again. */
const GPU_RETRY_MS = 5 * 60_000;
/** The gap between two CPU readings when there is no recent one to compare with. */
const FIRST_READING_GAP_MS = 250;
/** A previous CPU reading older than this is too stale to compare with. */
const STALE_READING_MS = 60_000;
const TOOL_TIMEOUT_MS = 3_000;

interface CpuReading {
  idle: number;
  total: number;
  at: number;
}

function readCpu(now: number): CpuReading {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total, at: now };
}

/** Busy share between two readings, 0 to 100, or null when no time passed. */
export function cpuPercent(prev: CpuReading, next: CpuReading): number | null {
  const total = next.total - prev.total;
  if (total <= 0) return null;
  const busy = 1 - (next.idle - prev.idle) / total;
  return Math.round(Math.min(1, Math.max(0, busy)) * 1000) / 10;
}

/**
 * `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,
 * nounits`: one card per line, memory in MiB. A field it can't read is "[N/A]" or similar.
 */
export function parseNvidiaSmi(stdout: string): GpuUsage[] {
  const number = (s: string | undefined): number | null => {
    const n = Number(s?.trim());
    return s !== undefined && s.trim() !== "" && Number.isFinite(n) ? n : null;
  };
  const mib = (s: string | undefined): number | null => {
    const n = number(s);
    return n === null ? null : Math.round(n * 1024 * 1024);
  };
  return stdout
    .split(/\r?\n/)
    .map((line) => line.split(","))
    .filter((parts) => parts.length >= 4 && (parts[0] ?? "").trim() !== "")
    .map((parts) => {
      const percent = number(parts[1]);
      return {
        name: (parts[0] ?? "").trim(),
        percent: percent === null ? null : Math.min(100, Math.max(0, percent)),
        memoryUsedBytes: mib(parts[2]),
        memoryTotalBytes: mib(parts[3]),
      };
    });
}

/**
 * macOS `vm_stat`: the reclaimable pages (free, inactive, speculative) count as available, the
 * way Activity Monitor does. Node's own free memory counts only the free pages there, which
 * makes a Mac look nearly full all the time.
 */
export function parseVmStat(stdout: string): number | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(stdout)?.[1]);
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
  const pages = (label: string) =>
    Number(new RegExp(`${label}:\\s+(\\d+)`).exec(stdout)?.[1] ?? 0) || 0;
  return (pages("Pages free") + pages("Pages inactive") + pages("Pages speculative")) * pageSize;
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: TOOL_TIMEOUT_MS, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Linux `/proc/meminfo`: `MemAvailable` is what a program can still use (free memory plus the
 * reclaimable cache), while Node's free memory counts only the free pages, like on a Mac.
 */
export function parseMeminfoAvailable(stdout: string): number | null {
  const kb = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(stdout)?.[1]);
  return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
}

/**
 * Free memory the OS reports, the way the System panel measures it (on macOS the reclaimable
 * pages `vm_stat` counts, on Linux `MemAvailable`, not just Node's free ones). Shared admission
 * reads it too: no turn starts while it is below the reserve (issue #4).
 */
export async function availableMemory(): Promise<number> {
  if (process.platform === "darwin") {
    const fromVmStat = await run("vm_stat", [])
      .then(parseVmStat)
      .catch(() => null);
    if (fromVmStat !== null) return fromVmStat;
  }
  if (process.platform === "linux") {
    const fromMeminfo = await readFile("/proc/meminfo", "utf8")
      .then(parseMeminfoAvailable)
      .catch(() => null);
    if (fromMeminfo !== null) return fromMeminfo;
  }
  return os.freemem();
}

/**
 * Samples the load of this computer for the System panel: CPU from the cores' busy time between
 * two readings, memory from the OS (`vm_stat` on macOS), and NVIDIA cards from `nvidia-smi` when
 * it is installed. Samples are cached briefly and concurrent requests share one.
 */
export class SystemUsageSampler {
  private lastCpu: CpuReading | null = null;
  private cached: { usage: SystemUsage; at: number } | null = null;
  private inflight: Promise<SystemUsage> | null = null;
  private gpuRetryAt = 0;

  async sample(): Promise<SystemUsage> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < CACHE_MS) return this.cached.usage;
    this.inflight ??= this.take().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async take(): Promise<SystemUsage> {
    let prev = this.lastCpu;
    if (!prev || Date.now() - prev.at > STALE_READING_MS) {
      prev = readCpu(Date.now());
      await sleep(FIRST_READING_GAP_MS);
    }
    const [gpus, available] = await Promise.all([this.gpus(), availableMemory()]);
    const next = readCpu(Date.now());
    this.lastCpu = next;
    const total = os.totalmem();
    const usage: SystemUsage = {
      sampledAt: new Date().toISOString(),
      cpu: { percent: cpuPercent(prev, next), cores: os.cpus().length },
      memory: { usedBytes: Math.max(0, Math.min(total, total - available)), totalBytes: total },
      gpus,
    };
    this.cached = { usage, at: Date.now() };
    return usage;
  }

  private async gpus(): Promise<GpuUsage[]> {
    if (Date.now() < this.gpuRetryAt) return [];
    try {
      const stdout = await run("nvidia-smi", [
        "--query-gpu=name,utilization.gpu,memory.used,memory.total",
        "--format=csv,noheader,nounits",
      ]);
      return parseNvidiaSmi(stdout);
    } catch {
      // No NVIDIA card or driver: ask again later rather than on every sample.
      this.gpuRetryAt = Date.now() + GPU_RETRY_MS;
      return [];
    }
  }
}
