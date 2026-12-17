import {
  agentEventToNewEvent,
  type ErrorInfo,
  type RawEventEnvelope,
  type Session,
  type Settings,
  type UserInput,
} from "@codeden/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToTurnRecord } from "../../db/rows";
import { turns } from "../../db/schema";
import { turnsNewestFirst } from "../../db/turn-order";
import { awaitsRetryDecision } from "../../events/reducer/retry";
import type { TurnRecord } from "../../events/reducer/types";
import type { EventStore } from "../../events/store";
import { errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import { armChunkedTimer, type ChunkedTimer, cancelChunkedTimer } from "../max-timer";
import type { SessionRepo } from "./repo";

/** Waits before the 1st, 2nd and 3rd automatic retry after a transient failure. */
export const RETRY_DELAYS_MS: readonly number[] = [20_000, 90_000, 5 * 60_000];
/** How long after a usage limit resets the session is continued. */
export const USAGE_LIMIT_MARGIN_MS = 60_000;

/** What to do about a session's failed root turn. */
export type RetryDecision =
  | { action: "retry"; turn: TurnRecord; error: ErrorInfo; attempt: number; at: number }
  | { action: "give_up"; turn: TurnRecord; error: ErrorInfo; attempt: number; exhausted: boolean }
  | { action: "none" };

export interface PlanOptions {
  enabled: boolean;
  delaysMs: readonly number[];
  usageMarginMs: number;
}

/**
 * Decide, from a session and its root turns (newest first), whether its last turn is retried
 * and when. Only an idle agent session whose last root turn, a work turn (never a compaction),
 * failed for a passing reason qualifies (`awaitsRetryDecision`); `attempt` counts the
 * consecutive such failures. A transient or provider-unavailable failure waits
 * `delaysMs[attempt - 1]` after the turn ended, a usage limit until `retryAt` plus the margin.
 * Past the last delay, without a reset time, or switched off: give up. Pure.
 */
export function planRetry(
  session: Session,
  rootTurns: readonly TurnRecord[],
  opts: PlanOptions,
): RetryDecision {
  const turn = rootTurns[0];
  if (!turn?.error || turn.status !== "failed" || session.status !== "idle") {
    return { action: "none" };
  }
  // "Continue where you left off" after a compaction would re-run the finished task before it.
  if (turn.kind === "compact") return { action: "none" };
  const error = turn.error;
  if (!awaitsRetryDecision(session, error)) return { action: "none" };
  let attempt = 0;
  for (const t of rootTurns) {
    if (t.kind === "compact" || t.status !== "failed" || !t.error) break;
    if (!awaitsRetryDecision(session, t.error)) break;
    attempt += 1;
  }
  const giveUp = (exhausted: boolean): RetryDecision => ({
    action: "give_up",
    turn,
    error,
    attempt,
    exhausted,
  });
  if (!opts.enabled) return giveUp(false);
  if (attempt > opts.delaysMs.length) return giveUp(true);
  const endedAt = Date.parse(turn.completedAt ?? turn.startedAt);
  if (error.kind === "usage_limit") {
    const resetsAt = error.retryAt ? Date.parse(error.retryAt) : Number.NaN;
    if (!Number.isFinite(resetsAt)) return giveUp(false);
    return { action: "retry", turn, error, attempt, at: resetsAt + opts.usageMarginMs };
  }
  const delay = opts.delaysMs[attempt - 1] ?? 0;
  return { action: "retry", turn, error, attempt, at: endedAt + delay };
}

/** "in 20s", "in 3 min", "in about 2 h 15 min". */
export function inAbout(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `in ${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  return `in about ${h} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/**
 * Who continues a failed turn: the provider switch that moved it to another model, or the
 * automatic retry that waits for the limit to reset. A switch decides asynchronously (provider
 * readiness, the model update), so it holds the turn as soon as the failure arrives; the
 * automatic retry then waits for it to say whether it took the turn or let it go.
 */
export interface ContinuationOwner {
  /** A switch is deciding who continues this failed turn: the automatic retry waits. */
  hold(sessionId: string, turnId: string): void;
  /** The switch continued the turn itself: the automatic retry must never send its own. */
  takenOver(sessionId: string, turnId: string): void;
  /** The switch cannot continue the turn: the automatic retry decides about it again. */
  release(sessionId: string, turnId: string): void;
}

/** The `codeden` message that continues the session. */
export function continueMessage(error: ErrorInfo): string {
  const reason =
    error.kind === "usage_limit"
      ? "usage limit reached"
      : error.kind === "provider_unavailable"
        ? "provider endpoint unavailable"
        : error.message.length > 160
          ? `${error.message.slice(0, 157)}...`
          : error.message;
  return `Previous turn stopped (${reason}); continue where you left off.`;
}

export interface AutoRetryDeps {
  db: Db;
  store: EventStore;
  repo: SessionRepo;
  inbox: Pick<InboxService, "raiseRunFailed">;
  settings: () => Settings;
  /** Send a message from CodeDen to an idle session. */
  send: (sessionId: string, input: UserInput) => Promise<unknown>;
  now?: () => number;
  delaysMs?: readonly number[];
  usageMarginMs?: number;
  log?: (message: string) => void;
}

/**
 * Automatic retries for agent sessions (§7.3 `ErrorInfo.kind`). A root turn that failed for a
 * passing reason leaves the session idle with no inbox item (the reducer, `awaitsRetryDecision`);
 * this service then continues it with a `codeden` message after a backoff (transient or an
 * unavailable provider endpoint: 20 s, 90 s, 5 min, at most three in a row) or a minute after a
 * usage limit resets, and says so in the transcript. A user message or Stop cancels a pending
 * retry. When the retries run out, or `sessions.autoRetry` is off, the session fails as it always
 * did: `failed` with a `run_failed` inbox item (and the PM notices that come from it). Pending
 * retries are derived from the turns and sessions tables, so a server restart picks them up
 * again. Orchestrator and PM sessions are never retried here.
 */
export class AutoRetry implements ContinuationOwner {
  private readonly timers = new Map<string, { turnId: string; timer: ChunkedTimer }>();
  /**
   * A provider switch deciding a failed turn, by session: the automatic retry waits for it.
   * `retried` remembers that a retry notice was already in the transcript when the switch took
   * the turn, so taking it over can resolve that notice instead of leaving it promising a retry.
   */
  private readonly switches = new Map<string, { turnId: string; retried: boolean }>();
  private unsubscribe: (() => void) | undefined;
  private stopped = false;

  constructor(private readonly deps: AutoRetryDeps) {}

  hold(sessionId: string, turnId: string): void {
    // A retry already waiting for the session belongs to the turn the switch now decides.
    const pending = this.timers.get(sessionId);
    this.dropTimer(sessionId);
    this.switches.set(sessionId, { turnId, retried: pending?.turnId === turnId });
  }

  takenOver(sessionId: string, turnId: string): void {
    const held = this.switches.get(sessionId);
    if (held?.turnId !== turnId) return;
    this.switches.delete(sessionId);
    this.dropTimer(sessionId);
    // The switch continued the turn itself: the retry notice must not keep promising one.
    if (held.retried) {
      this.say(sessionId, turnId, {
        message: "The provider switch continued this turn, so the automatic retry was cancelled.",
        data: { cancelled: true },
      });
    }
  }

  release(sessionId: string, turnId: string): void {
    if (this.switches.get(sessionId)?.turnId !== turnId) return;
    this.switches.delete(sessionId);
    if (this.stopped) return;
    // The switch let the turn go: decide about it again (it may be due now).
    queueMicrotask(() => this.evaluate(sessionId));
  }

  start(): void {
    this.stopped = false;
    this.unsubscribe = this.deps.store.subscribe((events) => this.onEvents(events));
    // Failures from before a restart: continue them or give up, as if they had just happened.
    setImmediate(() => {
      if (this.stopped) return;
      for (const session of this.deps.repo.list({ role: "agent", status: ["idle"] })) {
        this.evaluate(session.id);
      }
    });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.switches.clear();
    for (const { timer } of this.timers.values())
      cancelChunkedTimer(timer, (h) => clearTimeout(h as NodeJS.Timeout));
    this.timers.clear();
  }

  /** Sessions with a retry waiting (tests). */
  pending(): string[] {
    return [...this.timers.keys()];
  }

  private onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.sessionId) continue;
      const sessionId = e.sessionId;
      if (e.type === "agent.turn.failed") {
        // Before other listeners' deferred work (a queued message sent to the idle session).
        queueMicrotask(() => this.evaluate(sessionId));
      } else if (e.type === "agent.turn.started") {
        if (this.timers.has(sessionId))
          this.cancel(sessionId, "A new message was sent, so the automatic retry was cancelled.");
      } else if (e.type === "session.updated" && this.timers.has(sessionId)) {
        const { session } = e.payload as { session: Session };
        if (session.status !== "idle" || session.archivedAt) {
          this.switches.delete(sessionId);
          this.cancel(sessionId, "The automatic retry was cancelled.");
        }
      }
    }
  }

  /** Decide about a session's last root turn now: schedule, give up, or nothing. */
  evaluate(sessionId: string): void {
    try {
      const decision = this.decide(sessionId);
      if (decision.action === "retry") this.schedule(sessionId, decision);
      else if (decision.action === "give_up") this.giveUp(sessionId, decision);
    } catch (error) {
      this.deps.log?.(`auto-retry for ${sessionId}: ${errorMessage(error)}`);
    }
  }

  private decide(sessionId: string): RetryDecision {
    const session = this.deps.repo.find(sessionId)?.session;
    if (!session?.rootThreadId) return { action: "none" };
    const rootTurns = this.deps.db
      .select()
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.threadId, session.rootThreadId)))
      .orderBy(...turnsNewestFirst)
      .limit(10)
      .all()
      .map(rowToTurnRecord);
    const decision = planRetry(session, rootTurns, {
      enabled: this.deps.settings().sessions.autoRetry,
      delaysMs: this.deps.delaysMs ?? RETRY_DELAYS_MS,
      usageMarginMs: this.deps.usageMarginMs ?? USAGE_LIMIT_MARGIN_MS,
    });
    // A provider switch is deciding this turn (or continued it): only it acts on it.
    if (decision.action !== "none" && this.switches.get(sessionId)?.turnId === decision.turn.id) {
      return { action: "none" };
    }
    return decision;
  }

  private schedule(sessionId: string, plan: Extract<RetryDecision, { action: "retry" }>): void {
    const existing = this.timers.get(sessionId);
    if (existing) cancelChunkedTimer(existing.timer, (h) => clearTimeout(h as NodeJS.Timeout));
    const wait = Math.max(0, plan.at - this.now());
    const max = (this.deps.delaysMs ?? RETRY_DELAYS_MS).length;
    this.notice(sessionId, plan.turn, {
      message:
        plan.error.kind === "usage_limit"
          ? `Usage limit reached. CodeDen continues the session ${inAbout(wait)}, a minute after it resets.`
          : `Retrying automatically ${inAbout(wait)} (attempt ${plan.attempt} of ${max}).`,
      data: { attempt: plan.attempt, maxAttempts: max, retryAt: new Date(plan.at).toISOString() },
    });
    const timer = armChunkedTimer({
      at: plan.at,
      now: () => this.now(),
      setTimer: (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      },
      clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
      onDue: () => void this.fire(sessionId, plan.turn.id),
    });
    this.timers.set(sessionId, { turnId: plan.turn.id, timer });
  }

  private async fire(sessionId: string, turnId: string): Promise<void> {
    this.timers.delete(sessionId);
    if (this.stopped) return;
    let decision: RetryDecision;
    try {
      decision = this.decide(sessionId);
    } catch (error) {
      this.deps.log?.(`auto-retry for ${sessionId}: ${errorMessage(error)}`);
      return;
    }
    if (decision.action === "give_up") return this.giveUp(sessionId, decision);
    if (decision.action !== "retry" || decision.turn.id !== turnId) return;
    this.deps.log?.(`auto-retry: continuing session ${sessionId} (attempt ${decision.attempt})`);
    try {
      const text = continueMessage(decision.error);
      await this.deps.send(sessionId, { text, attachments: [], from: "codeden" });
    } catch (error) {
      this.deps.log?.(`auto-retry for ${sessionId}: ${errorMessage(error)}`);
      this.giveUp(sessionId, { ...decision, action: "give_up", exhausted: false });
    }
  }

  /** Fail the session the usual way, with the `run_failed` item the reducer would have raised. */
  private giveUp(sessionId: string, decision: Extract<RetryDecision, { action: "give_up" }>): void {
    this.dropTimer(sessionId);
    if (decision.exhausted) {
      this.notice(sessionId, decision.turn, {
        message: `Stopped retrying after ${decision.attempt - 1} automatic ${decision.attempt === 2 ? "retry" : "retries"}.`,
        data: { attempt: decision.attempt },
      });
    }
    const session = this.deps.repo.update(sessionId, (s) =>
      s.status === "idle" ? { ...s, status: "failed" } : s,
    );
    if (session.status !== "failed") return;
    this.deps.inbox.raiseRunFailed(session, `${decision.turn.id}:failed`, decision.error.message);
  }

  private cancel(sessionId: string, message: string): void {
    const pending = this.timers.get(sessionId);
    if (!pending) return;
    this.dropTimer(sessionId);
    this.say(sessionId, pending.turnId, { message, data: { cancelled: true } });
  }

  /** Replace the retry's notice on a turn with a final one. */
  private say(
    sessionId: string,
    turnId: string,
    body: { message: string; data: Record<string, string | number | boolean> },
  ): void {
    const turn = this.deps.db
      .select()
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.id, turnId)))
      .get();
    if (turn) this.notice(sessionId, rowToTurnRecord(turn), body);
  }

  /** Clear a session's waiting retry without saying anything in its transcript. */
  private dropTimer(sessionId: string): void {
    const pending = this.timers.get(sessionId);
    if (!pending) return;
    cancelChunkedTimer(pending.timer, (h) => clearTimeout(h as NodeJS.Timeout));
    this.timers.delete(sessionId);
  }

  /** The retry's notice in the failed turn, replaced as the retry's state changes. */
  private notice(
    sessionId: string,
    turn: TurnRecord,
    body: { message: string; data: Record<string, string | number | boolean> },
  ): void {
    this.deps.store.append([
      agentEventToNewEvent(sessionId, {
        type: "item.completed",
        threadId: turn.threadId,
        turnId: turn.id,
        item: {
          id: `auto-retry-${turn.id}`,
          kind: "notice",
          status: "completed",
          level: "info",
          code: "auto_retry",
          message: body.message,
          data: body.data,
        },
      }),
    ]);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
