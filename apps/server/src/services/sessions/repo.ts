import {
  agentEventToNewEvent,
  type Item,
  type ItemOf,
  type ItemRecord,
  type ListSessionsQuery,
  type NewEvent,
  type Session,
  SessionStartMeta,
  type ThreadItemsPage,
  type ThreadItemsQuery,
  type ToolCallItem,
  type Turn,
  type Usage,
  type UserInput,
  type WorkSummary,
  type WorkspaceRequest,
} from "@codeden/contracts";
import {
  and,
  asc,
  type Column,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToInbox, rowToItemRecord, rowToSession, rowToTurn } from "../../db/rows";
import { automationRuns, checkpoints, inboxItems, items, sessions, turns } from "../../db/schema";
import { turnsOldestFirst } from "../../db/turn-order";
import type { Tx } from "../../events/projection-db";
import type { EventStore } from "../../events/store";
import { notFound } from "../errors";
import type { LimitWait, RoleFallback } from "../orchestration/role-fallback";
import { ACTIVE_RUN_STATUSES, ACTIVE_SESSION_STATUSES } from "./conflicts";
import type { ForkStart } from "./fork";
import type { UnansweredStart } from "./unanswered-start";

/** Session ids per query of `modelsOf`, so no query has too many parameters. */
const ID_CHUNK = 500;

/** A `file_edit` tool call. */
export type FileEditCall = Extract<ToolCallItem, { toolKind: "file_edit" }>;

/** What a queued session needs to start later (kept with its start metadata). */
export interface PendingStart {
  input?: UserInput;
  workspace: WorkspaceRequest;
  /** Starts tried while the runner was draining or away, for the retry backoff (#27). */
  attempts?: number;
}

/**
 * Start metadata as stored: the public `SessionStartMeta` plus a pending start, the PR
 * feedback already sent per PR number (`PrFeedbackService`) and, for the orchestrator and PMs,
 * whether their latest turn carries the user's request (`LoopGuard`).
 */
export type StoredStartMeta = SessionStartMeta & {
  pending?: PendingStart | null;
  prFeedback?: Record<string, { rounds: number; keys: string[] }>;
  /**
   * Whether the turn this role session's last accepted delivery started carries the user's
   * request (false while a delivery is in flight), so a turn that outlives a server restart
   * keeps it. Absent: never recorded, treated as not the user's.
   */
  turnFromUser?: boolean;
  /**
   * On an orchestrator or PM session: the role's provider setting (`settings.providers.<role>
   * .provider`, `auto` included) the session was started under, or the latest value it was
   * checked against. The role moves to a fresh session only when the setting differs from it
   * (`RoleSessions`). Absent on sessions started before it was recorded, until that setting
   * next changes.
   */
  roleProvider?: string;
  /**
   * On an orchestrator or PM session that runs on a fallback provider because the role's own hit
   * its usage limit (`RoleFallback`): where the role goes back to, and when.
   */
  fallback?: RoleFallback | null;
  /**
   * A role's failed turn message waiting for every model's limit to reset (`RoleLimitSwitch`):
   * a restart arms it again from here.
   */
  limitWait?: LimitWait | null;
  /** A fork's workspace plan (§9): prepared before any start until the worktree exists. */
  forkStart?: ForkStart | null;
  /**
   * The workspace a start asked for (§9), until it is prepared: a first start that fails keeps
   * it, and the next start (a message, a restart) prepares it first. A session never runs in the
   * project folder in place of the worktree it asked for. Absent on sessions started before it
   * existed, and on forks, which keep `forkStart`.
   */
  workspaceStart?: WorkspaceRequest | null;
  /**
   * A handoff's or a review's brief (§9) until a start delivers it: a first start that fails
   * keeps it, and the next start sends it first, with the message that starts it.
   */
  handoffBrief?: UserInput | null;
  /**
   * The session was started or resumed on a provider that keeps its conversations out of its own
   * apps' history (`capabilities.vendorHistory`). When a runner starts, its sweep archives such
   * sessions' conversations that a crash or kill left listed (`ProviderHistoryService.sweep`).
   * Older conversations stay for the user to hide (Settings > Providers).
   */
  vendorHistory?: boolean;
  /**
   * The last start failed only because the runner didn't answer it (`unanswered-start.ts`): no
   * failure of the provider, and the session may still have opened. Cleared once a start or
   * resume of it is answered.
   */
  startUnanswered?: UnansweredStart | null;
};

/**
 * A folder as `SessionRepo.inFolder` compares it: forward slashes, no trailing slash, ASCII
 * lower case (what SQLite's `lower()` does).
 */
export function folderKey(folder: string): string {
  return folder
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** Session rows and transcript reads. Every session change goes through the event log. */
export class SessionRepo {
  constructor(
    private readonly db: Db,
    private readonly store: EventStore,
  ) {}

  find(
    id: string,
  ): { session: Session; usage: Usage | null; startMeta: StoredStartMeta | null } | undefined {
    const row = this.db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row) return undefined;
    return {
      session: rowToSession(row),
      usage: row.usage ?? null,
      startMeta: row.startMeta ?? null,
    };
  }

  get(id: string): Session {
    const found = this.find(id);
    if (!found) throw notFound(`No session ${id}`, "session_not_found");
    return found.session;
  }

  /** Insert a new session (and its start metadata) in one transaction. */
  create(session: Session, startMeta: StoredStartMeta): void {
    this.store.append(
      [{ type: "session.created", sessionId: session.id, payload: { session } }],
      (tx) => {
        tx.update(sessions).set({ startMeta }).where(eq(sessions.id, session.id)).run();
      },
    );
  }

  /**
   * Apply `change` to the current row and append `session.updated` when it changed. Synchronous
   * end to end, so there is no read-modify-write race with event ingestion.
   */
  /** Only the owning server can grant an exclusive transition. Delivery and cleanup
   * check this synchronously before the first await. The intent is also in the event log. */
  private readonly transitioning = new Set<string>();
  moving(id: string) {
    return this.transitioning.has(id);
  }
  async exclusive<T>(ids: string[], action: () => Promise<T>): Promise<T> {
    if (ids.some((id) => this.moving(id)))
      throw new Error("Workspace is busy. Retry when the operation finishes.");
    for (const id of ids) this.transitioning.add(id);
    try {
      return await action();
    } finally {
      for (const id of ids) this.transitioning.delete(id);
    }
  }
  workspaceUpdate(ids: string[], change: (session: Session) => Session) {
    this.store.append(
      ids.map((sessionId) => ({
        type: "session.updated" as const,
        sessionId,
        payload: { session: change(this.get(sessionId)) },
      })),
    );
  }
  workspaceSessions() {
    return this.db
      .select()
      .from(sessions)
      .where(or(isNotNull(sessions.worktreePath), isNotNull(sessions.workspace)))
      .all()
      .map(rowToSession);
  }
  update(id: string, change: (s: Session) => Session): Session {
    const current = this.get(id);
    const next = change(current);
    if (next === current) return current;
    const session = { ...next, updatedAt: new Date().toISOString() };
    this.store.append(
      [{ type: "session.updated", sessionId: id, payload: { session } }],
      // An archived session never runs again, so its limit wait is stale: a later restore
      // (an abandoned role switch puts the session back) must not arm it at the next start.
      session.archivedAt ? (tx) => dropLimitWait(tx, id) : undefined,
    );
    return session;
  }

  setStartMeta(id: string, change: (meta: StoredStartMeta | null) => StoredStartMeta): void {
    const meta = change(this.find(id)?.startMeta ?? null);
    this.db.update(sessions).set({ startMeta: meta }).where(eq(sessions.id, id)).run();
  }

  /**
   * Role sessions with a limit wait (`RoleLimitSwitch`), archived ones included: a restart
   * arms the current waits again and drops the ones an archived session kept from an older
   * build, which a later restore would otherwise re-arm.
   */
  limitWaits(): { session: Session; wait: LimitWait }[] {
    const rows = this.db
      .select()
      .from(sessions)
      .where(sql`json_extract(${sessions.startMeta}, '$.limitWait') is not null`)
      .all();
    const waits: { session: Session; wait: LimitWait }[] = [];
    for (const row of rows) {
      const wait = row.startMeta?.limitWait;
      if (wait) waits.push({ session: rowToSession(row), wait });
    }
    return waits;
  }

  /** Public view of the start metadata. */
  publicStartMeta(meta: StoredStartMeta | null): SessionStartMeta | null {
    return meta ? SessionStartMeta.parse(meta) : null;
  }

  list(query: ListSessionsQuery = {}): Session[] {
    const conditions: SQL[] = [];
    if (query.projectId) conditions.push(eq(sessions.projectId, query.projectId));
    if (query.status?.length) conditions.push(inArray(sessions.status, query.status));
    if (query.workKey) conditions.push(eq(sessions.workKey, query.workKey));
    if (query.role) conditions.push(eq(sessions.role, query.role));
    if (query.ids?.length) conditions.push(inArray(sessions.id, query.ids));
    return this.db
      .select()
      .from(sessions)
      .where(and(...conditions))
      .orderBy(desc(sessions.createdAt))
      .limit(1000)
      .all()
      .map(rowToSession);
  }

  /**
   * The model of each of these sessions that exists (null: the provider's default), by id. Not
   * capped like `list`: a session far down a busy project's list is still found.
   */
  modelsOf(ids: Iterable<string>): Map<string, string | null> {
    const all = [...new Set(ids)];
    const out = new Map<string, string | null>();
    for (let i = 0; i < all.length; i += ID_CHUNK) {
      const rows = this.db
        .select({ id: sessions.id, model: sessions.model })
        .from(sessions)
        .where(inArray(sessions.id, all.slice(i, i + ID_CHUNK)))
        .all();
      for (const r of rows) out.set(r.id, r.model);
    }
    return out;
  }

  /**
   * Every session working in `folder` (its cwd or its worktree), compared without ASCII case,
   * slash style or a trailing slash. Not capped like `list`: cleanup must see each one.
   */
  inFolder(folder: string): Session[] {
    const target = folderKey(folder);
    const key = (column: Column) => sql`lower(rtrim(replace(${column}, ${"\\"}, '/'), '/'))`;
    return this.db
      .select()
      .from(sessions)
      .where(
        or(sql`${key(sessions.cwd)} = ${target}`, sql`${key(sessions.worktreePath)} = ${target}`),
      )
      .all()
      .map(rowToSession);
  }

  /**
   * A project's agent sessions in `status` that aren't archived, newest first. Not capped like
   * `list` (whose cap archived sessions count toward): a one-time cleanup must see each one,
   * however many sessions came after it.
   */
  unarchivedAgents(projectId: string, status: Session["status"][]): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.projectId, projectId),
          eq(sessions.role, "agent"),
          inArray(sessions.status, status),
          isNull(sessions.archivedAt),
        ),
      )
      .orderBy(desc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /**
   * Agent sessions whose worktree hasn't been removed, newest first: what the worktree cleanup
   * sweep checks. Not capped like `list`: a session older than a thousand others is still swept.
   */
  withWorktrees(): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.role, "agent"),
          isNotNull(sessions.worktreePath),
          isNull(sessions.worktreeRemovedAt),
        ),
      )
      .orderBy(desc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /**
   * Every agent session of a project, newest first. Not capped like `list`: archiving a project
   * cleans up each one, however many sessions came after it.
   */
  agentsOf(projectId: string): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.projectId, projectId), eq(sessions.role, "agent")))
      .orderBy(desc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /** Queued sessions, oldest first. */
  queued(): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.status, "queued"))
      .orderBy(asc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /** Sessions a start may be opening (starting, or queued behind work), oldest first. */
  starting(): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(inArray(sessions.status, ["starting", "queued"]))
      .orderBy(asc(sessions.createdAt))
      .all()
      .map(rowToSession);
  }

  /** Whether another session is running (or waiting on) a turn: the machine is busy. */
  busy(exceptId?: string): boolean {
    const row = this.db
      .select({ n: count() })
      .from(sessions)
      .where(
        and(
          exceptId ? ne(sessions.id, exceptId) : undefined,
          inArray(sessions.status, ["running", "waiting"]),
        ),
      )
      .get();
    return (row?.n ?? 0) > 0;
  }

  /** Running or queued work in a project: sessions and automation runs (§8.4). */
  activeWork(projectId: string | null): WorkSummary[] {
    const sessionRows = this.db
      .select()
      .from(sessions)
      .where(
        and(
          projectId === null ? undefined : eq(sessions.projectId, projectId),
          inArray(sessions.status, [...ACTIVE_SESSION_STATUSES]),
        ),
      )
      .orderBy(asc(sessions.createdAt))
      .all()
      .map(rowToSession)
      .filter((s) => s.projectId === projectId);
    const runRows = this.db
      .select()
      .from(automationRuns)
      .where(inArray(automationRuns.status, [...ACTIVE_RUN_STATUSES]))
      .all()
      // A run whose session is listed already is the same work; list it once.
      .filter((r) => r.projectId === projectId)
      .filter((r) => !(r.sessionId && sessionRows.some((s) => s.id === r.sessionId)));
    return [
      ...sessionRows.map(
        (s): WorkSummary => ({
          kind: "session",
          id: s.id,
          sessionId: s.id,
          projectId: s.projectId,
          startedBy: s.startedBy,
          purpose: s.purpose,
          workKey: s.workKey,
          scope: s.scope,
          progress: s.progress,
          status: s.status,
          startedAt: s.createdAt,
        }),
      ),
      ...runRows.map(
        (r): WorkSummary => ({
          kind: "automation_run",
          id: r.id,
          sessionId: r.sessionId,
          projectId: r.projectId,
          startedBy: r.startedBy,
          purpose: r.purpose,
          workKey: r.workKey,
          scope: r.scope,
          progress: r.progress,
          status: r.status,
          startedAt: r.startedAt,
        }),
      ),
    ];
  }

  /**
   * Close what a runner that went away without a word (crash, kill, power loss) left open in a
   * session it no longer hosts (§4.2). Turns still `running` end as interrupted by a restart,
   * which cancels their approvals and provider questions and dismisses their inbox items; any
   * other provider request still open is cancelled too, so none of them can keep the session
   * `waiting`. CodeDen's deferred `ask_user` questions outlive their turn and stay open.
   * Returns how many turns and requests it closed.
   */
  closeOrphanedTurns(sessionId: string): number {
    const running = this.db
      .select()
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.status, "running")))
      .orderBy(...turnsOldestFirst)
      .all();
    const ended = new Set(running.map((t) => t.id));
    const requests = this.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, sessionId),
          inArray(items.kind, ["approval_request", "user_question"]),
          eq(items.status, "in_progress"),
        ),
      )
      .all()
      .map(rowToItemRecord)
      .filter((r) => !ended.has(r.turnId))
      .filter((r) => !(r.item.kind === "user_question" && r.item.deferred));
    const root = this.find(sessionId)?.session.rootThreadId;
    const isRoot = (t: { threadId: string }) => Number(t.threadId === root);
    const events: NewEvent[] = [
      ...requests.map((r) =>
        agentEventToNewEvent(sessionId, {
          type: "item.completed",
          threadId: r.threadId,
          turnId: r.turnId,
          item: { ...r.item, status: "cancelled" } as Item,
        }),
      ),
      // Child threads first, so the root turn ends last and sets the session's status.
      ...running
        .sort((a, b) => isRoot(a) - isRoot(b))
        .map((t) =>
          agentEventToNewEvent(sessionId, {
            type: "turn.interrupted",
            threadId: t.threadId,
            turnId: t.id,
            reason: "runner_restart",
          }),
        ),
    ];
    if (events.length > 0) this.store.append(events);
    return events.length;
  }

  /**
   * Cancel a session's open requests that can no longer be answered because the session
   * ended (completed, failed or stopped, #29): approvals and provider questions always,
   * deferred `ask_user` questions only when `includeDeferred` — a failed session's deferred
   * question can still be answered (the answer arrives as a message and revives it), while
   * a completed or stopped session's process is gone. Nothing is approved: each request
   * ends cancelled, and the reducer dismisses its inbox item. Returns how many were cancelled.
   */
  cancelOpenRequests(sessionId: string, includeDeferred: boolean): number {
    const requests = this.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, sessionId),
          inArray(items.kind, ["approval_request", "user_question"]),
          eq(items.status, "in_progress"),
        ),
      )
      .all()
      .map(rowToItemRecord)
      .filter((r) => !(r.item.kind === "user_question" && r.item.deferred) || includeDeferred);
    if (requests.length === 0) return 0;
    this.store.append(
      requests.map((r) =>
        agentEventToNewEvent(sessionId, {
          type: "item.completed",
          threadId: r.threadId,
          turnId: r.turnId,
          item: { ...r.item, status: "cancelled" } as Item,
        }),
      ),
    );
    return requests.length;
  }

  /**
   * Expire every open request of an ended session (completed, failed or stopped), including
   * an inbox item left open behind a request that is already closed: the sweep a restart
   * runs so approvals orphaned before they expired on session end (#29) clear on their own.
   * A failed session's deferred `ask_user` question stays answerable, as in
   * `cancelOpenRequests`. Returns how many requests and inbox items were closed.
   */
  expireEndedSessionRequests(): number {
    const ended = new Map(
      this.db
        .select({ id: sessions.id, status: sessions.status })
        .from(sessions)
        .where(inArray(sessions.status, ["completed", "failed", "stopped"]))
        .all()
        .map((s): [string, string] => [s.id, s.status]),
    );
    if (ended.size === 0) return 0;
    let closed = 0;
    const open = this.db
      .select({ sessionId: items.sessionId })
      .from(items)
      .where(
        and(
          inArray(items.kind, ["approval_request", "user_question"]),
          eq(items.status, "in_progress"),
        ),
      )
      .all();
    for (const sessionId of new Set(open.map((r) => r.sessionId))) {
      const status = ended.get(sessionId);
      if (!status) continue;
      closed += this.cancelOpenRequests(sessionId, status !== "failed");
    }
    const now = new Date().toISOString();
    const orphans = this.db
      .select()
      .from(inboxItems)
      .where(and(eq(inboxItems.status, "open"), inArray(inboxItems.kind, ["approval", "question"])))
      .all()
      .map(rowToInbox)
      .filter((i) => i.sessionId !== null && ended.has(i.sessionId))
      .filter((i) => {
        // A failed session's deferred question is still answerable; leave its item alone.
        if (ended.get(i.sessionId as string) !== "failed" || !i.itemId) return true;
        const mirrored = this.item(i.sessionId as string, i.itemId)?.item;
        return !(mirrored?.kind === "user_question" && mirrored.deferred);
      });
    if (orphans.length > 0) {
      this.store.append(
        orphans.map((item) => ({
          type: "inbox.updated" as const,
          sessionId: item.sessionId,
          payload: {
            item: {
              ...item,
              status: "dismissed" as const,
              resolution: { status: "cancelled", reason: "session ended" },
              resolvedAt: now,
              updatedAt: now,
            },
          },
        })),
      );
      closed += orphans.length;
    }
    return closed;
  }

  item(sessionId: string, itemId: string): ItemRecord | undefined {
    const row = this.db
      .select()
      .from(items)
      .where(and(eq(items.sessionId, sessionId), eq(items.id, itemId)))
      .get();
    return row ? rowToItemRecord(row) : undefined;
  }

  /** A page of a thread's items by position (newest page by default). */
  threadPage(sessionId: string, threadId: string, q: ThreadItemsQuery): ThreadItemsPage {
    const base = [eq(items.sessionId, sessionId), eq(items.threadId, threadId)];
    const newestFirst = q.after === undefined;
    const rows = this.db
      .select()
      .from(items)
      .where(
        and(
          ...base,
          q.before !== undefined ? lt(items.position, q.before) : undefined,
          q.after !== undefined ? gt(items.position, q.after) : undefined,
        ),
      )
      .orderBy(newestFirst ? desc(items.position) : asc(items.position))
      .limit(q.limit + 1)
      .all();
    const more = rows.length > q.limit;
    const page = rows.slice(0, q.limit).map(rowToItemRecord);
    if (newestFirst) page.reverse();
    const first = page[0]?.position;
    const last = page.at(-1)?.position;
    const exists = (cond: SQL) =>
      this.db
        .select({ id: items.id })
        .from(items)
        .where(and(...base, cond))
        .limit(1)
        .get() !== undefined;
    return {
      threadId,
      items: page,
      hasMoreBefore: newestFirst ? more : first !== undefined && exists(lt(items.position, first)),
      hasMoreAfter: newestFirst ? last !== undefined && exists(gt(items.position, last)) : more,
    };
  }

  /**
   * How many turns the session has had, subagent turns included. It only grows (a turn's row is
   * written when it starts and kept), so two equal counts mean no turn started in between.
   */
  turnCount(sessionId: string): number {
    const row = this.db
      .select({ n: sql<number>`count(*)` })
      .from(turns)
      .where(eq(turns.sessionId, sessionId))
      .get();
    return row?.n ?? 0;
  }

  /** One of the session's turns, or null when it has none with that id. */
  turn(sessionId: string, turnId: string): Turn | null {
    const row = this.db
      .select()
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.id, turnId)))
      .get();
    return row ? rowToTurn(row) : null;
  }

  /** The index of the checkpoint written when a turn ended (§9), or null when there is none. */
  turnCheckpoint(sessionId: string, turnId: string): number | null {
    const row = this.db
      .select({ index: checkpoints.index })
      .from(checkpoints)
      .where(and(eq(checkpoints.sessionId, sessionId), eq(checkpoints.turnId, turnId)))
      .orderBy(desc(checkpoints.index))
      .limit(1)
      .get();
    return row?.index ?? null;
  }

  /** The ids of the session's root-thread turns, oldest first (by start); turn N is at N - 1. */
  rootTurnIds(session: Session): string[] {
    if (!session.rootThreadId) return [];
    return this.db
      .select({ id: turns.id })
      .from(turns)
      .where(and(eq(turns.sessionId, session.id), eq(turns.threadId, session.rootThreadId)))
      .orderBy(...turnsOldestFirst)
      .all()
      .map((r) => r.id);
  }

  /**
   * Root-thread items of the given kinds, in thread order: all of them, or with `newest` only
   * that many of the latest (still oldest first).
   */
  rootItems(session: Session, kinds: Item["kind"][], newest?: number): Item[] {
    if (!session.rootThreadId) return [];
    const query = this.db
      .select({ data: items.data })
      .from(items)
      .where(
        and(
          eq(items.sessionId, session.id),
          eq(items.threadId, session.rootThreadId),
          inArray(items.kind, kinds),
        ),
      )
      .orderBy(newest === undefined ? asc(items.position) : desc(items.position));
    const rows = (newest === undefined ? query.all() : query.limit(newest).all()).map(
      (r) => r.data,
    );
    return newest === undefined ? rows : rows.reverse();
  }

  /** Paths touched by a group of running builders. Project just the names
   * once in SQLite, avoiding a transcript and patch download per session. */
  editedPaths(sessionIds: string[]): Map<string, Set<string>> {
    const result = new Map<string, Set<string>>();
    if (!sessionIds.length) return result;
    const paths = this.db
      .selectDistinct({
        id: items.sessionId,
        path: sql<string>`json_extract(edit.value, '$.path')`,
        previous: sql<string | null>`json_extract(edit.value, '$.previousPath')`,
      })
      .from(items)
      .innerJoin(sql`json_each(${items.data}, '$.changes') AS edit`, sql`1`)
      .where(
        and(
          inArray(items.sessionId, sessionIds),
          eq(items.kind, "tool_call"),
          sql`json_extract(${items.data}, '$.toolKind') = 'file_edit'`,
        ),
      )
      .all();
    for (const { id, path, previous } of paths) {
      const files = result.get(id) ?? new Set<string>();
      if (path) files.add(path);
      if (previous) files.add(previous);
      result.set(id, files);
    }
    return result;
  }

  /** Every `file_edit` tool call of the session, subagents' included, oldest first. */
  fileEdits(sessionId: string): FileEditCall[] {
    return this.db
      .select({ data: items.data })
      .from(items)
      .where(
        and(
          eq(items.sessionId, sessionId),
          eq(items.kind, "tool_call"),
          sql`json_extract(${items.data}, '$.toolKind') = 'file_edit'`,
        ),
      )
      .orderBy(asc(items.createdAt), asc(items.position))
      .all()
      .flatMap((r) =>
        r.data.kind === "tool_call" && r.data.toolKind === "file_edit" ? [r.data] : [],
      );
  }

  /** Follow-ups of the latest root-thread turn that produced some (§7.5). */
  latestFollowups(session: Session): ItemOf<"followups"> | null {
    if (!session.rootThreadId) return null;
    const row = this.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, session.id),
          eq(items.threadId, session.rootThreadId),
          eq(items.kind, "followups"),
        ),
      )
      .orderBy(desc(items.position))
      .limit(1)
      .get();
    return row?.data.kind === "followups" ? row.data : null;
  }
}

/**
 * Forget a session's limit wait (`RoleLimitSwitch` keeps it in the start metadata). Runs inside
 * the archive's transaction, so the wait never outlives the archive.
 */
function dropLimitWait(tx: Tx, id: string): void {
  const row = tx
    .select({ startMeta: sessions.startMeta })
    .from(sessions)
    .where(eq(sessions.id, id))
    .get();
  if (!row?.startMeta?.limitWait) return;
  tx.update(sessions)
    .set({ startMeta: { ...row.startMeta, limitWait: null } })
    .where(eq(sessions.id, id))
    .run();
}
