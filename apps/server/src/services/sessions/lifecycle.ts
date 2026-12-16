import {
  type AgentEventOf,
  agentEventToNewEvent,
  type RawEventEnvelope,
  type Session,
} from "@codeden/contracts";
import { and, asc, desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToItemRecord } from "../../db/rows";
import { items } from "../../db/schema";
import type { EventStore } from "../../events/store";
import type { McpTokenStore } from "../../mcp/tokens";
import type { SettingsStore } from "../../settings-store";
import { errorMessage } from "../errors";
import type { UtilityService } from "../utility";
import { findConflicts } from "./conflicts";
import type { SessionRepo } from "./repo";
import type { SessionService } from "./session-service";
import { type TurnSlots, unlimitedTurnSlots } from "./turn-slots";

export interface LifecycleDeps {
  db: Db;
  store: EventStore;
  repo: SessionRepo;
  sessions: SessionService;
  settings: SettingsStore;
  utility: UtilityService;
  tokens: McpTokenStore;
  /** Which sessions a connected UI is watching (the realtime hub's transcript watches). */
  presence?: SessionPresence;
  /** The turns running at once across every project (issue #4); its slots are freed here. */
  turnSlots?: TurnSlots;
  log?: (message: string) => void;
}

/** A UI's transcript watches: a session nobody watches gets no follow-up suggestions. */
export interface SessionPresence {
  isWatched(sessionId: string): boolean;
}

/**
 * Session statuses after which its MCP tokens are revoked (§8.3). Not `failed`: a failed turn
 * leaves the provider process running with its token, and the next message reaches that same
 * process; a session whose process is gone is resumed with a freshly minted token, and the
 * old one is revoked once the runner has started it (`SessionLauncher`).
 */
const ENDED = new Set(["stopped", "completed"]);

/** Statuses of a session that has ended: its pending approvals expire with it (#29). */
const EXPIRED_ON_END = new Set(["completed", "failed", "stopped"]);

/** Statuses after which the session runs no turn: its shared turn slot goes back (issue #4). */
const SETTLED = new Set(["idle", "interrupted", "completed", "failed", "stopped"]);

/**
 * Reacts to committed events: starts queued sessions whose blockers finished (§8.4 `wait`),
 * sends queued messages when a session goes idle, and runs utility-model hooks after a root
 * turn completes. Work is deferred so it never appends inside a store notification.
 */
export class SessionLifecycle {
  private drainScheduled = false;
  /** When the armed drain fires, so an earlier one can replace it. */
  private drainAt = 0;
  /** Sessions whose title is being generated. */
  private readonly titling = new Set<string>();
  private readonly turns: TurnSlots;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly deps: LifecycleDeps) {
    this.turns = deps.turnSlots ?? unlimitedTurnSlots();
  }

  /** The armed queue drain (at the earliest retry time, or 30 s at most). */
  private admissionTimer?: NodeJS.Timeout;
  /** The 30 s sweep of starts that made no progress (#5), separate from the queue drain. */
  private sweepTimer?: NodeJS.Timeout;
  start(): void {
    // A start that made no progress for 10 minutes explains itself and offers Retry (#5).
    this.sweepTimer = setInterval(() => this.deps.sessions.sweepStalledStarts(), 30000);
    this.sweepTimer.unref?.();
    this.unsubscribe = this.deps.store.subscribe((events) => this.onEvents(events));
    this.scheduleDrain();
  }

  stop(): void {
    clearTimeout(this.admissionTimer);
    this.admissionTimer = undefined;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    this.drainScheduled = false;
    this.drainAt = 0;
    this.unsubscribe?.();
  }

  /** Start every queued session that no longer conflicts with earlier work. */
  drainQueue(): void {
    const queued = this.deps.repo.queued();
    queued.forEach((session, index) => {
      if (session.workspace?.paused || this.deps.repo.moving(session.id)) return;
      if (session.workspace?.waiting && Date.parse(session.workspace.waiting.retryAt) > Date.now())
        return;
      const later = new Set(queued.slice(index + 1).map((s) => s.id));
      const others = this.deps.repo
        .activeWork(session.projectId)
        .filter((w) => w.id !== session.id && !later.has(w.id));
      const blockers = findConflicts({ workKey: session.workKey, scope: session.scope }, others);
      if (blockers.length === 0) this.deps.sessions.startQueued(session);
    });
    this.armRetry();
  }

  /**
   * Wake the queue at the earliest `waiting.retryAt` (a draining runner, a limit, a sign-in),
   * and at least every 30 s as a fallback for anything that finished without an event.
   */
  private armRetry(): void {
    if (this.admissionTimer) return;
    const now = Date.now();
    let at = now + 30_000;
    for (const session of this.deps.repo.queued()) {
      const waiting = session.workspace?.waiting;
      const retryAt = waiting ? Date.parse(waiting.retryAt) : Number.NaN;
      if (Number.isFinite(retryAt) && retryAt < at) at = retryAt;
    }
    this.scheduleDrain(Math.max(250, at - now));
  }

  private onEvents(events: RawEventEnvelope[]): void {
    let sessionsChanged = false;
    for (const e of events) {
      if (e.type === "session.created" || e.type === "session.updated") {
        sessionsChanged = true;
        const { session } = e.payload as { session: Session };
        if (ENDED.has(session.status)) this.deps.tokens.revokeSession(session.id);
        if (EXPIRED_ON_END.has(session.status)) {
          // An ended session's approvals can no longer be answered: expire them instead of
          // leaving a dead prompt in the inbox that only a restart cleared (#29). Deferred
          // until after this notification, like the other work here, and never approves
          // anything. A failed session keeps its deferred ask_user questions: an answer
          // arrives as a message and revives it.
          const includeDeferred = session.status !== "failed";
          const id = session.id;
          setImmediate(() => {
            try {
              this.deps.repo.cancelOpenRequests(id, includeDeferred);
            } catch (error) {
              this.deps.log?.(`approvals: expiring ${id}'s requests: ${errorMessage(error)}`);
            }
          });
        }
        const settled = session.status === "idle" || session.status === "failed";
        if (settled && this.deps.sessions.hasOutbox(session.id)) {
          setImmediate(() => void this.deps.sessions.flushOutbox(session.id));
        }
        // Its turn is over: the shared slot goes to the next one waiting (issue #4).
        if (SETTLED.has(session.status) && this.turns.release(session.id)) {
          setImmediate(() => {
            this.deps.sessions.resumeTurnWaiters();
            this.scheduleDrain();
          });
        }
      } else if (
        (e.type === "agent.item.started" || e.type === "agent.item.completed") &&
        e.sessionId
      ) {
        const { item } = e.payload as AgentEventOf<"item.started">;
        if (item.kind === "user_message" && item.input.text.trim()) {
          const sessionId = e.sessionId;
          const text = item.input.text;
          setImmediate(() => void this.titleFromFirstMessage(sessionId, text));
        }
      } else if (e.type === "agent.turn.completed" && e.sessionId) {
        const sessionId = e.sessionId;
        const event = e.payload as AgentEventOf<"turn.completed">;
        setImmediate(() => void this.afterTurn(sessionId, event));
      }
    }
    if (sessionsChanged) this.scheduleDrain();
  }

  /**
   * Name an untitled session after its first user message (§7.4). Never throws, and skipped
   * while the machine is busy with another session's turn: a title can wait for a free one.
   */
  private async titleFromFirstMessage(sessionId: string, text: string): Promise<void> {
    if (this.titling.has(sessionId)) return;
    const session = this.deps.repo.find(sessionId)?.session;
    if (!session || session.title || this.deps.repo.busy(sessionId)) return;
    this.titling.add(sessionId);
    try {
      const title = await this.deps.utility.sessionTitle({
        session,
        finalMessage: null,
        firstMessage: text,
      });
      if (title) this.deps.repo.update(sessionId, (s) => (s.title ? s : { ...s, title }));
    } catch (error) {
      this.deps.log?.(`utility title: ${errorMessage(error)}`);
    } finally {
      this.titling.delete(sessionId);
    }
  }

  private scheduleDrain(waitMs = 0): void {
    const at = Date.now() + waitMs;
    // An event may move the drain earlier, never later than the one already armed.
    if (this.drainScheduled && this.drainAt <= at) return;
    clearTimeout(this.admissionTimer);
    this.drainScheduled = true;
    this.drainAt = at;
    this.admissionTimer = setTimeout(() => {
      this.drainScheduled = false;
      this.drainAt = 0;
      this.admissionTimer = undefined;
      try {
        this.drainQueue();
      } catch (error) {
        this.deps.log?.(`queue: ${errorMessage(error)}`);
      }
    }, waitMs);
    this.admissionTimer.unref?.();
  }

  /**
   * Utility-model hooks (§7.4, §7.5); no-ops with the default `UtilityService`. Not after a
   * compaction: it gives no answer to suggest follow-ups or a title from.
   */
  private async afterTurn(sessionId: string, event: AgentEventOf<"turn.completed">): Promise<void> {
    try {
      const session = this.deps.repo.find(sessionId)?.session;
      if (!session || session.rootThreadId !== event.threadId) return;
      if (this.deps.repo.turn(sessionId, event.turnId)?.kind === "compact") return;
      const settings = this.deps.settings.get();
      const turnItems = this.deps.db
        .select()
        .from(items)
        .where(and(eq(items.sessionId, sessionId), eq(items.turnId, event.turnId)))
        .orderBy(desc(items.position))
        .all()
        .map(rowToItemRecord);
      const final = turnItems.find((r) => r.item.kind === "assistant_message")?.item;
      const changedFiles = turnItems.flatMap((r) =>
        r.item.kind === "tool_call" && r.item.toolKind === "file_edit"
          ? r.item.changes.map((c) => c.path)
          : [],
      );
      const first = this.deps.db
        .select()
        .from(items)
        .where(and(eq(items.sessionId, sessionId), eq(items.kind, "user_message")))
        .orderBy(asc(items.createdAt))
        .limit(1)
        .get();
      const ctx = {
        session,
        finalMessage: final?.kind === "assistant_message" ? final.text : null,
        firstMessage: first?.data.kind === "user_message" ? first.data.input.text : null,
        changedFiles: [...new Set(changedFiles)],
      };

      if (
        !session.title &&
        !this.titling.has(sessionId) &&
        !this.deps.repo.busy(sessionId) &&
        settings.utilityModel.jobs.sessionTitles
      ) {
        const title = await this.deps.utility.sessionTitle(ctx);
        if (title) this.deps.repo.update(sessionId, (s) => (s.title ? s : { ...s, title }));
      }
      const hasFollowups = turnItems.some((r) => r.item.kind === "followups");
      // Suggestions are optional work: only for a session someone is watching, and not while
      // the machine is busy with another turn.
      const wanted = this.deps.presence?.isWatched(sessionId) ?? true;
      if (
        !hasFollowups &&
        wanted &&
        !this.deps.repo.busy(sessionId) &&
        settings.followups.enabled &&
        settings.utilityModel.jobs.followups
      ) {
        const suggestions = await this.deps.utility.suggestFollowups(ctx);
        if (suggestions && suggestions.length > 0) {
          this.deps.store.append([
            agentEventToNewEvent(sessionId, {
              type: "item.completed",
              threadId: event.threadId,
              turnId: event.turnId,
              item: {
                id: `followups-${event.turnId}`,
                kind: "followups",
                status: "completed",
                source: "utility",
                suggestions: suggestions.slice(0, 4),
              },
            }),
          ]);
        }
      }
    } catch (error) {
      this.deps.log?.(`utility hooks: ${errorMessage(error)}`);
    }
  }
}
