import { randomUUID } from "node:crypto";
import {
  type Project,
  type SendOncePart,
  type SendOncePartOutcome,
  type SendOncePreview,
  type SendOncePreviewPart,
  type SendOnceRecord,
  type SendOnceRecordPart,
  type SendOnceResult,
  type SendOnceResultItem,
  type SendOnceTrackedPart,
  type SendOnceTrackedRecord,
  type SessionStatus,
  StartSessionRequest,
  type StartSessionResponse,
} from "@codeden/contracts";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { sendOnces } from "../../db/schema-orchestration";
import type { EventStore } from "../../events/store";
import { errorMessage, notFound } from "../errors";
import type { ProjectService } from "../projects/project-service";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import type { ConflictService } from "./conflicts";
import { splitInstruction } from "./send-once-split";

/** Preview drafts kept before they are sent or age out; one confirm draft at a time is usual. */
const DRAFT_LIMIT = 20;
/** A preview older than this is gone when its send arrives (the flow starts over). */
const DRAFT_TTL_MS = 60 * 60 * 1000;
/** Sent instructions listed at once, newest first. */
const LIST_LIMIT = 50;

export interface SendOnceDeps {
  db: Db;
  store: EventStore;
  sessions: SessionService;
  projects: ProjectService;
  /** Live session state for the list. */
  repo: SessionRepo;
  /** Records the conflict inbox item a conflicting part resolves through, and reads it back. */
  conflicts: Pick<ConflictService, "record" | "get">;
}

/**
 * Send once (the control page, #24): one long instruction is split per project, checked in
 * an editable preview, and on send each part becomes a real agent session the owner started.
 * The sent instruction is persisted as a `send_once.created` event with its parts, so its
 * progress stays readable in one place (`list`, `get`) until every part is done. The unsent
 * preview draft is in-memory by design: nothing starts until the owner sends, a lost draft
 * is re-pasted, and a send consumes its draft so it can never be sent twice.
 */
export class SendOnceService {
  private readonly drafts = new Map<
    string,
    { originalText: string; parts: SendOncePreviewPart[]; createdAt: number }
  >();

  constructor(private readonly deps: SendOnceDeps) {}

  /** Split `text` per project and hold the draft for its send (the confirm step). */
  preview(text: string): SendOncePreview {
    const projects = this.deps.projects
      .list()
      .filter((p) => !p.archivedAt)
      .map((p) => ({ id: p.id, name: p.name }));
    const parts = splitInstruction(text, projects);
    const id = `so_${randomUUID()}`;
    const now = Date.now();
    for (const [draftId, draft] of this.drafts) {
      if (now - draft.createdAt > DRAFT_TTL_MS) this.drafts.delete(draftId);
    }
    this.drafts.set(id, { originalText: text, parts, createdAt: now });
    while (this.drafts.size > DRAFT_LIMIT) {
      const oldest = [...this.drafts.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      this.drafts.delete(oldest[0]);
    }
    return { id, originalText: text, parts, createdAt: new Date(now).toISOString() };
  }

  /**
   * Send the (edited) parts: each assigned part starts a user session in its project, each
   * unassigned part is returned flagged (never guessed), and the whole send is persisted
   * with what each part came back as, so it can be tracked afterwards. The result is a
   * partial success whenever some parts started: per-part outcomes ride in `items`, so the
   * HTTP answer stays 200 and only faults (an unknown preview) are errors.
   */
  async send(previewId: string, parts: SendOncePart[]): Promise<SendOnceResult> {
    const draft = this.drafts.get(previewId);
    if (!draft || Date.now() - draft.createdAt > DRAFT_TTL_MS) {
      throw notFound(
        "The preview is gone (it may have expired). Start again.",
        "preview_not_found",
      );
    }
    // Consume the draft before starting anything: a retry can never send the same split twice.
    this.drafts.delete(previewId);
    const batchId = `so_${randomUUID()}`;
    const items: SendOnceResultItem[] = [];
    const unassigned: SendOnceResult["unassigned"] = [];
    const recordParts: SendOnceRecordPart[] = [];
    for (const part of parts) {
      const partId = `sop_${randomUUID()}`;
      if (!part.projectId) {
        unassigned.push({ text: part.text, reason: "No project assigned" });
        recordParts.push({
          id: partId,
          projectId: null,
          projectName: null,
          text: part.text,
          title: part.title ?? null,
          sessionId: null,
          conflictId: null,
          outcome: "unassigned",
          error: null,
        });
        continue;
      }
      const started = await this.startPart(part);
      items.push(started.item);
      recordParts.push({ id: partId, ...started.record });
    }
    const record: SendOnceRecord = {
      id: batchId,
      originalText: draft.originalText,
      parts: recordParts,
      sentAt: new Date().toISOString(),
    };
    this.deps.store.append([{ type: "send_once.created", sessionId: null, payload: { record } }]);
    return { previewId, batchId, items, unassigned };
  }

  /** Sent instructions, newest first, each part carrying its session's live status. */
  list(): SendOnceTrackedRecord[] {
    const rows = this.deps.db
      .select()
      .from(sendOnces)
      .orderBy(desc(sendOnces.sentAt))
      .limit(LIST_LIMIT)
      .all();
    return rows.map((row) => this.withLiveState(row.record));
  }

  /** One sent instruction with its parts' live status. */
  get(id: string): SendOnceTrackedRecord {
    const row = this.deps.db.select().from(sendOnces).where(eq(sendOnces.id, id)).get();
    if (!row) throw notFound(`No send ${id}`, "send_not_found");
    return this.withLiveState(row.record);
  }

  /** Start one part's session, mapping every outcome onto the result item and the record. */
  private async startPart(part: SendOncePart): Promise<{
    item: SendOnceResultItem;
    record: Omit<SendOnceRecordPart, "id">;
  }> {
    const projectId = part.projectId;
    if (!projectId) throw new Error("unreachable: unassigned parts are collected before this");
    let project: Project | undefined;
    try {
      project = this.deps.projects.get(projectId);
    } catch {
      project = undefined;
    }
    const projectName = project?.name ?? part.projectName ?? null;
    const failed = (error: string, outcome: SendOncePartOutcome = "failed") => ({
      item: {
        projectId,
        projectName,
        sessionId: null,
        conflictId: null,
        status: outcome === "skipped" ? ("skipped" as const) : ("failed" as const),
        error,
        link: null,
      },
      record: {
        projectId,
        projectName,
        text: part.text,
        title: part.title ?? null,
        sessionId: null,
        conflictId: null,
        outcome,
        error,
      },
    });
    if (!project) return failed("The project no longer exists");
    if (project.archivedAt) return failed("The project is archived");
    const title = part.title?.trim() || clipTitle(part.text);
    const req = StartSessionRequest.parse({
      projectId,
      role: "agent",
      purpose: title,
      title,
      // The session is the owner's: PR feedback and notices treat it like any they start.
      startedBy: { kind: "user" },
      input: { text: part.text, attachments: [] },
    });
    try {
      const result: StartSessionResponse = await this.deps.sessions.start(req);
      switch (result.status) {
        case "started":
        case "joined":
          return {
            item: {
              projectId,
              projectName,
              sessionId: result.sessionId,
              conflictId: null,
              status: "started",
              error: null,
              link: `/sessions/${result.sessionId}`,
            },
            record: {
              projectId,
              projectName,
              text: part.text,
              title: part.title ?? null,
              sessionId: result.sessionId,
              conflictId: null,
              outcome: "started",
              error: null,
            },
          };
        case "queued":
          return {
            item: {
              projectId,
              projectName,
              sessionId: result.sessionId,
              conflictId: null,
              status: "queued",
              error: null,
              link: `/sessions/${result.sessionId}`,
            },
            record: {
              projectId,
              projectName,
              text: part.text,
              title: part.title ?? null,
              sessionId: result.sessionId,
              conflictId: null,
              outcome: "queued",
              error: null,
            },
          };
        case "skipped":
          return failed("Nothing was started", "skipped");
        case "conflict": {
          // Like a start through POST /api/sessions: the conflict becomes an inbox item the
          // owner resolves (wait, skip, join or force), and the part follows its outcome.
          const conflictId =
            result.conflictId ?? this.deps.conflicts.record(req, result.existing).id;
          return {
            item: {
              projectId,
              projectName,
              sessionId: null,
              conflictId,
              status: "conflict",
              error: null,
              link: `/inbox?item=${conflictId}`,
            },
            record: {
              projectId,
              projectName,
              text: part.text,
              title: part.title ?? null,
              sessionId: null,
              conflictId,
              outcome: "conflict",
              error: null,
            },
          };
        }
      }
    } catch (error) {
      return failed(errorMessage(error));
    }
  }

  /**
   * The record as the list serves it: every part with its live status, raw session status
   * and progress. A conflict part whose inbox item was resolved follows the session the
   * resolution started (or joined); resolved with no session, it stands as failed.
   */
  private withLiveState(record: SendOnceRecord): SendOnceTrackedRecord {
    const parts: SendOnceTrackedPart[] = record.parts.map((part) => {
      const sessionId = part.sessionId ?? this.conflictSessionId(part.conflictId);
      const session = sessionId ? this.deps.repo.find(sessionId)?.session : undefined;
      return {
        ...part,
        sessionId: sessionId ?? null,
        status: this.partStatus(part, session?.status),
        sessionStatus: session?.status ?? null,
        progress: session?.progress ?? null,
        link: sessionId
          ? `/sessions/${sessionId}`
          : part.conflictId
            ? `/inbox?item=${part.conflictId}`
            : null,
      };
    });
    const done = parts.every(
      (p) =>
        p.projectId === null ||
        p.status === "done" ||
        p.status === "failed" ||
        p.status === "stopped",
    );
    return { ...record, parts, status: done ? "done" : "in_progress" };
  }

  private partStatus(
    part: SendOnceRecordPart,
    sessionStatus: SessionStatus | undefined,
  ): SendOnceTrackedPart["status"] {
    if (!part.projectId) return "unassigned";
    if (sessionStatus) {
      switch (sessionStatus) {
        case "created":
        case "queued":
        case "starting":
          return "queued";
        case "idle":
        case "running":
        case "interrupted":
          return "running";
        case "waiting":
          return "needs_you";
        case "completed":
          return "done";
        case "failed":
          return "failed";
        case "stopped":
          return "stopped";
      }
    }
    if (part.conflictId) {
      // Still open in the inbox it waits; resolved without a session it never started.
      return this.conflictIsOpen(part.conflictId) ? "conflict" : "failed";
    }
    return "failed";
  }

  /** The session a resolved conflict's saved outcome started or joined, when there is one. */
  private conflictSessionId(conflictId: string | null): string | undefined {
    if (!conflictId) return undefined;
    try {
      const outcome = this.deps.conflicts.get(conflictId).outcome as
        | { sessionId?: unknown }
        | null
        | undefined;
      return typeof outcome?.sessionId === "string" ? outcome.sessionId : undefined;
    } catch {
      return undefined;
    }
  }

  private conflictIsOpen(conflictId: string): boolean {
    try {
      return this.deps.conflicts.get(conflictId).status === "open";
    } catch {
      return false;
    }
  }
}

/** One line for a part's title when none was edited in: the text itself, clipped. */
function clipTitle(text: string): string {
  const line = text.split("\n")[0]?.trim() ?? text;
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}
