import { availableParallelism, totalmem } from "node:os";
import type { Session } from "@codeden/contracts";
import { ServiceError } from "../errors";

const GIB = 1024 ** 3;

/** Memory one turn is assumed to need when sizing the automatic limit and admitting a turn. */
export const MEMORY_PER_TURN_BYTES = 4 * GIB;
/** The automatic limit never goes above this: more turns than this help no ordinary PC. */
export const MAX_AUTOMATIC_TURNS = 8;

/**
 * The limit `auto` picks for this machine: half its cores, one turn per 4 GiB of memory,
 * and at least one (issue #4). A 6-core, 32 GB PC gets 3.
 */
export function automaticTurnLimit(
  memoryBytes = totalmem(),
  cores = availableParallelism(),
): number {
  const byCores = Math.max(1, Math.floor(cores / 2));
  const byMemory = Math.max(1, Math.floor(memoryBytes / MEMORY_PER_TURN_BYTES));
  return Math.max(1, Math.min(MAX_AUTOMATIC_TURNS, byCores, byMemory));
}

/** The setting resolved for this machine: a number is itself, `auto` is `automaticTurnLimit`. */
export function resolveTurnLimit(
  setting: number | "auto",
  memoryBytes = totalmem(),
  cores = availableParallelism(),
): number {
  return setting === "auto" ? automaticTurnLimit(memoryBytes, cores) : Math.max(1, setting);
}

/**
 * The most turns one project may hold while another project has a turn waiting: half the
 * limit (rounded up), so a project with work always gets a slot (issue #4). With nobody else
 * waiting a single project may use the whole limit.
 */
export function projectTurnLimit(limit: number): number {
  return Math.max(1, Math.ceil(Math.max(1, limit) / 2));
}

/** Why a turn waits, and its place in the line of turns waiting for one (1 is next). */
export interface TurnWait {
  reason: string;
  position: number;
}

/** A turn's answer: a slot to release when it ends, or why it waits and cannot start yet. */
export type TurnAdmission =
  | { granted: true; release: () => void }
  | { granted: false; wait: TurnWait };

/** What admission reads: the setting now, the memory now, the reserve now (settings change live). */
export interface TurnSlotsDeps {
  /** The most turns at once (`resolveTurnLimit` of the setting). */
  limit: () => number;
  /** Free memory the OS reports (`availableMemory` in `system-usage.ts`). */
  availableMemory: () => Promise<number>;
  /** Free memory kept for the machine itself, in bytes, on top of a turn's estimate (0: none). */
  reserveBytes: () => number;
  now?: () => number;
}

type Participant = Pick<Session, "id" | "projectId" | "role">;

/**
 * The turns running at once across every project (issue #4): one shared pool, not one per
 * project, and no turn starts unless free memory leaves room for its estimate above the
 * reserve. The orchestrator and the project managers stay outside it, so the factory's own
 * coordination never waits behind agent turns.
 *
 * A holder keeps its slot until its turn settles (`SessionLifecycle` releases it), so an idle
 * agent session holds none. Admission never waits: a refused turn stays queued in its session
 * or message queue, which is what makes the queue survive a restart, and is retried when a slot
 * frees.
 */
export class TurnSlots {
  private readonly held = new Map<string, { projectId: string | null; at: number }>();
  /** Refused turns, in the order they were refused, for their place in line. */
  private readonly waiting = new Map<string, { projectId: string | null; at: number }>();
  private readonly now: () => number;

  constructor(private readonly deps: TurnSlotsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The orchestrator and project managers are outside the limit: their turns always start. */
  exempt(session: Pick<Session, "role">): boolean {
    return session.role !== "agent";
  }

  /**
   * Ask for a turn slot. Granted (with a release) when there is room in the limit, free memory
   * leaves room for a turn above the reserve, and the project keeps to its share while another
   * project waits; otherwise refused with the reason and place in line, nothing held.
   */
  async admit(session: Participant): Promise<TurnAdmission> {
    if (this.exempt(session)) return { granted: true, release: () => {} };
    // Already counted (a retry of the same start): no second slot, and nothing to release here.
    if (this.held.has(session.id)) return { granted: true, release: () => {} };
    const available = await this.deps.availableMemory();
    const limit = Math.max(1, this.deps.limit());
    const reserve = Math.max(0, this.deps.reserveBytes());
    // The reserve keeps the machine itself out of swapping; a new turn needs its own estimate
    // on top of it (issue #63), not just the reserve.
    if (available - reserve < MEMORY_PER_TURN_BYTES) {
      return this.refuse(
        session,
        `Waiting for memory (${size(available)} free, ${size(reserve)} kept in reserve, a turn needs ${size(MEMORY_PER_TURN_BYTES)})`,
      );
    }
    if (this.held.size >= limit) {
      return this.refuse(session, `Waiting for a free turn (${this.held.size} running)`);
    }
    const share = projectTurnLimit(limit);
    // Fairness only while another project has a turn waiting: one project alone may use every
    // slot, and once another waits, the project that holds more than its share gives way.
    if (
      this.heldInProject(session.projectId) >= share &&
      this.otherProjectWaiting(session.projectId)
    ) {
      return this.refuse(session, `Waiting for a free turn (this project already runs ${share})`);
    }
    this.held.set(session.id, { projectId: session.projectId, at: this.now() });
    this.waiting.delete(session.id);
    return { granted: true, release: this.releaser(session.id) };
  }

  /**
   * The turn ended (or was stopped): free its slot. Returns whether it held one, so the
   * caller can retry the waiters only when something actually freed.
   */
  release(sessionId: string): boolean {
    this.waiting.delete(sessionId);
    return this.held.delete(sessionId);
  }

  /**
   * A refused turn will not run after all (its session is gone, archived or has no work left):
   * drop it from the line, so fairness and `waitingIds` count only turns that can still start.
   */
  forget(sessionId: string): void {
    this.waiting.delete(sessionId);
  }

  /** Turns running now, all projects or one. */
  heldTurns(projectId?: string): number {
    return projectId === undefined ? this.held.size : this.heldInProject(projectId);
  }

  /** Sessions refused for a turn, so a freed slot can retry them (oldest first). */
  waitingIds(): string[] {
    return [...this.waiting.keys()];
  }

  private heldInProject(projectId: string | null): number {
    let count = 0;
    for (const holder of this.held.values()) if (holder.projectId === projectId) count++;
    return count;
  }

  /** Whether a turn of another project waits, so this project keeps to its share. */
  private otherProjectWaiting(projectId: string | null): boolean {
    for (const waiter of this.waiting.values()) if (waiter.projectId !== projectId) return true;
    return false;
  }

  private refuse(session: Participant, reason: string): TurnAdmission {
    this.waiting.set(session.id, { projectId: session.projectId, at: this.now() });
    const position = [...this.waiting.keys()].indexOf(session.id) + 1;
    const line = position === 1 ? "next in line" : `${ordinal(position)} in line`;
    return { granted: false, wait: { reason: `${reason}: ${line}`, position } };
  }

  private releaser(sessionId: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(sessionId);
    };
  }
}

/** No shared limit, for callers and tests that don't wire one (the real one is in `container`). */
export function unlimitedTurnSlots(): TurnSlots {
  return new TurnSlots({
    limit: () => Number.MAX_SAFE_INTEGER,
    availableMemory: async () => Number.MAX_SAFE_INTEGER,
    reserveBytes: () => 0,
  });
}

/** A turn refused by the shared limit or the memory reserve: it retries when a slot frees. */
export class TurnLimitError extends ServiceError {
  constructor(readonly wait: TurnWait) {
    super(409, "turn_limit", wait.reason);
  }
}

/** Whether an error is a `TurnLimitError` (across modules, without reading its message). */
export function isTurnLimitError(error: unknown): boolean {
  return error instanceof ServiceError && error.code === "turn_limit";
}

function ordinal(n: number): string {
  const rest = n % 100;
  const suffix =
    rest >= 11 && rest <= 13
      ? "th"
      : n % 10 === 1
        ? "st"
        : n % 10 === 2
          ? "nd"
          : n % 10 === 3
            ? "rd"
            : "th";
  return `${n}${suffix}`;
}

/** Memory for a person: GB with one decimal, MB below one. */
function size(bytes: number): string {
  return bytes >= GIB
    ? `${(bytes / GIB).toFixed(1)} GB`
    : `${Math.max(0, Math.round(bytes / 1024 ** 2))} MB`;
}
