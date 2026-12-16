import {
  ConflictDecision,
  type GithubConnection,
  type GithubPr,
  type GithubPrDetails,
  type ProjectStatus,
  type SendOncePreviewPart,
  type SendOnceRecord,
  type SendOnceTrackedRecord,
  type Session,
  type StartSessionResponse,
  type WorkSummary,
} from "@codeden/contracts";
import type { CodeDenClient } from "../client";
import { checks, mockIssues, mockPrs, searchPrChecksLater } from "./fixtures/github";
import { mockPrDiff } from "./fixtures/github-pr-diffs";
import { makeSession } from "./fixtures/helpers";
import { uid } from "./live";
import type { MockWorld } from "./world";

const delay = <T>(value: T, ms = 120): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

const now = () => new Date().toISOString();

const connection: GithubConnection = {
  connected: true,
  source: "gh",
  login: "leon",
  message: null,
};

type OrchestrationParts = Pick<
  CodeDenClient,
  "orchestration" | "github" | "updateSession" | "listConflicts" | "resolveConflict"
>;

interface Deps {
  sendMessage: CodeDenClient["sendMessage"];
  /** Start a fresh agent session for a forced conflict; returns its id. */
  createSession: (projectId: string, prompt: string, workKey: string) => string;
}

function summary(s: Session): WorkSummary {
  return {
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
  };
}

/** Orchestration, conflicts and GitHub for the mock client. */
export function mockOrchestration(world: MockWorld, deps: Deps): OrchestrationParts {
  const roleSession = (role: "orchestrator" | "pm", projectId: string | null) =>
    world.snapshot.sessions.find(
      (s) =>
        s.role === role && !s.archivedAt && (role === "orchestrator" || s.projectId === projectId),
    );
  const ensure = (role: "orchestrator" | "pm", projectId: string | null): Session => {
    const found = roleSession(role, projectId);
    if (found) return found;
    const session = makeSession({
      id: uid("s"),
      projectId,
      role,
      status: "idle",
      provider: "claude",
      model: "sonnet",
      purpose: role === "pm" ? "Project manager" : "Orchestrator",
      workKey: role === "pm" ? `pm:${projectId}` : "orchestrator:main",
    });
    world.emitDomain({ type: "session.created", sessionId: null, payload: { session } });
    return session;
  };
  const projectStatus = (projectId: string): ProjectStatus => {
    const project = world.snapshot.projects.find((p) => p.id === projectId);
    const sessions = world.snapshot.sessions.filter(
      (s) => s.projectId === projectId && s.role === "agent",
    );
    const inbox = world.snapshot.inbox.filter(
      (i) => i.projectId === projectId && i.status === "open",
    );
    return {
      project: {
        id: projectId,
        name: project?.name ?? projectId,
        kind: project?.kind ?? "local",
        mode: project?.autonomyMode ?? "assisted",
      },
      running: sessions
        .filter((s) => ["starting", "running", "waiting"].includes(s.status))
        .map(summary),
      queued: sessions.filter((s) => s.status === "queued").map(summary),
      scheduled: world.snapshot.scheduled.filter((r) => r.projectId === projectId),
      inbox: {
        open: inbox.length,
        items: inbox.map((i) => ({
          id: i.id,
          kind: i.kind,
          title: i.title,
          sessionId: i.sessionId,
        })),
      },
      recent: [],
      factory: null,
    };
  };
  /** Send-once drafts and sent records for the mock (#24), newest first. */
  const drafts = new Map<string, string>();
  const sends: SendOnceRecord[] = [];
  const liveStatus = (
    status: Session["status"],
  ): SendOnceTrackedRecord["parts"][number]["status"] => {
    switch (status) {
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
  };
  const trackedSend = (record: SendOnceRecord): SendOnceTrackedRecord => {
    const parts = record.parts.map((part) => {
      const session = part.sessionId
        ? world.snapshot.sessions.find((s) => s.id === part.sessionId)
        : undefined;
      const status = !part.projectId
        ? ("unassigned" as const)
        : session
          ? liveStatus(session.status)
          : part.outcome === "conflict"
            ? ("conflict" as const)
            : ("failed" as const);
      return {
        ...part,
        status,
        sessionStatus: session?.status ?? null,
        progress: session?.progress ?? null,
        link: part.sessionId ? `/sessions/${part.sessionId}` : null,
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
  };
  // PR 57's checks move on 20 s after the mock starts, so the next refetch shows a check finish.
  const startedAt = Date.now();
  const live = (p: GithubPrDetails): GithubPrDetails =>
    p.number === 57 && Date.now() - startedAt > 20_000
      ? { ...p, checks: checks(searchPrChecksLater) }
      : p;
  const prsFor = (projectId: string): GithubPr[] =>
    mockPrs
      .filter((p) => p.projectId === projectId)
      .map(live)
      .map(
        ({ body: _b, additions: _a, deletions: _d, changedFiles: _c, files: _f, ...rest }) => rest,
      );
  const prById = (id: string) => {
    const found = mockPrs.find((p) => p.id === id);
    if (!found) throw new Error(`No PR ${id}`);
    return live(found);
  };

  return {
    async updateSession(id, patch) {
      const session = world.snapshot.sessions.find((s) => s.id === id);
      if (!session) throw new Error("Session not found");
      const next = { ...session, ...patch, updatedAt: new Date().toISOString() } as Session;
      world.emitDomain({ type: "session.updated", sessionId: id, payload: { session: next } });
      return next;
    },
    listConflicts: (q = {}) =>
      delay(world.conflicts.filter((c) => !q.projectId || c.projectId === q.projectId)),
    async resolveConflict(id, request) {
      const record = world.conflicts.find((c) => c.id === id);
      if (!record) throw new Error("Conflict not found");
      world.conflicts = world.conflicts.filter((c) => c.id !== id);
      // Like the server: `start` replaces the saved request; only the decision is kept.
      const decision = ConflictDecision.parse(request);
      const text = request.start?.input?.text || record.request.purpose;
      let result: StartSessionResponse = { status: "skipped" };
      if (decision.resolution === "join") {
        await deps.sendMessage(decision.sessionId, { text }, "queue");
        result = { status: "joined", sessionId: decision.sessionId };
      }
      if (decision.resolution === "force" && record.projectId) {
        const sessionId = deps.createSession(
          record.projectId,
          text.split("\n")[0] || record.request.purpose,
          request.start?.workKey ?? record.request.workKey,
        );
        result = { status: "started", sessionId };
      }
      const now = new Date().toISOString();
      const item = world.snapshot.inbox.find((i) => i.id === id);
      if (item)
        world.emitDomain({
          type: "inbox.updated",
          sessionId: null,
          payload: { item: { ...item, status: "resolved", resolvedAt: now, updatedAt: now } },
        });
      return {
        conflict: { ...record, status: "resolved", resolution: decision, resolvedAt: now },
        result,
      };
    },
    orchestration: {
      ensure: (role, projectId) => delay(ensure(role, projectId)),
      async send(role, projectId, input, whenBusy = "queue") {
        const session = ensure(role, projectId);
        // Like the server: a message to a busy role session waits in its queue.
        await deps.sendMessage(session.id, input, whenBusy === "steer" ? "steer" : "queue");
        return { sessionId: session.id, status: "sent" };
      },
      // Like the server: archive the current role session and start an empty one.
      async startFresh(role, projectId, sessionId) {
        const current = roleSession(role, projectId);
        if (current?.id !== sessionId)
          throw new Error("This is no longer the current conversation");
        if (current.status === "running" || current.status === "waiting") {
          throw new Error("A turn is running. Wait for it to finish, then start fresh.");
        }
        const archived = { ...current, status: "stopped" as const, archivedAt: now() };
        world.emitDomain({
          type: "session.updated",
          sessionId: current.id,
          payload: { session: archived },
        });
        return delay({ session: ensure(role, projectId), archivedSessionId: current.id });
      },
      projectStatus: (id) => delay(projectStatus(id)),
      overview: () =>
        delay({
          generatedAt: new Date().toISOString(),
          projects: world.snapshot.projects.map((p) => projectStatus(p.id)),
          sharedWork: [],
          pmMessages: [],
        }),
      notices: () => delay([]),
      // Send once (#24) in the mock: the same preview -> edit -> send -> track shape, with
      // sessions created through the mock's own start path and tracked from the snapshot.
      async previewSendOnce(text) {
        const projects = world.snapshot.projects.filter((p) => !p.archivedAt);
        const chunks = text
          .split(/[\n;]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        const parts: SendOncePreviewPart[] = (chunks.length ? chunks : [text]).map((chunk) => {
          const found = projects.find((p) => chunk.toLowerCase().includes(p.name.toLowerCase()));
          return {
            projectId: found?.id ?? null,
            projectName: found?.name ?? null,
            text: chunk,
            title: chunk.slice(0, 80),
            assigned: found !== undefined,
            reason: found ? null : "No project named in this part — pick one before sending",
          };
        });
        const id = uid("so");
        drafts.set(id, text);
        return delay({ id, originalText: text, parts, createdAt: now() });
      },
      async sendOnce(request) {
        const originalText = drafts.get(request.previewId);
        if (originalText === undefined) throw new Error("The preview is gone. Start again.");
        drafts.delete(request.previewId);
        const batchId = uid("so");
        const items = [];
        const unassigned = [];
        const parts = [];
        for (const [index, part] of request.parts.entries()) {
          const partId = uid("sop");
          if (!part.projectId) {
            unassigned.push({ text: part.text, reason: "No project assigned" });
            parts.push({
              id: partId,
              projectId: null,
              projectName: null,
              text: part.text,
              title: part.title ?? null,
              sessionId: null,
              conflictId: null,
              outcome: "unassigned" as const,
              error: null,
            });
            continue;
          }
          const sessionId = deps.createSession(
            part.projectId,
            part.text,
            `send-once:${batchId}:${index}`,
          );
          const projectName =
            world.snapshot.projects.find((p) => p.id === part.projectId)?.name ??
            part.projectName ??
            null;
          items.push({
            projectId: part.projectId,
            projectName,
            sessionId,
            conflictId: null,
            status: "started" as const,
            error: null,
            link: `/sessions/${sessionId}`,
          });
          parts.push({
            id: partId,
            projectId: part.projectId,
            projectName,
            text: part.text,
            title: part.title ?? null,
            sessionId,
            conflictId: null,
            outcome: "started" as const,
            error: null,
          });
        }
        sends.unshift({ id: batchId, originalText, parts, sentAt: now() });
        return delay({ previewId: request.previewId, batchId, items, unassigned });
      },
      listSendOnce: () => delay(sends.map(trackedSend)),
    },
    github: {
      connection: () => delay(connection),
      issues: (projectId) =>
        delay({
          connection,
          sync: null,
          issues: mockIssues.filter((i) => i.projectId === projectId),
        }),
      prs: (projectId) => delay({ connection, sync: null, prs: prsFor(projectId) }),
      async issue(projectId, number) {
        const found = mockIssues.find((i) => i.projectId === projectId && i.number === number);
        if (!found) throw new Error("Issue not found");
        return delay({ ...found, recentComments: [] });
      },
      sync: (projectId) =>
        delay({
          projectId,
          lastSyncAt: new Date().toISOString(),
          lastError: null,
          intervalMs: 60_000,
          nextSyncAt: null,
        }),
      pr: (id) => delay(prById(id)),
      prDiff: (id) => delay(mockPrDiff(prById(id)), 300),
      merge: () => delay({ merged: true, sha: "9f8e7d6" }),
      async session(sessionId) {
        const session = world.snapshot.sessions.find((s) => s.id === sessionId);
        const pr = mockPrs.find((p) => p.sessionId === sessionId);
        return delay({
          connection,
          issue: session?.issue ?? null,
          pr: pr ? (prsFor(pr.projectId).find((p) => p.id === pr.id) ?? null) : null,
        });
      },
      async createIssue(projectId, req) {
        const number = Math.max(0, ...mockIssues.map((i) => i.number)) + 1;
        const now = new Date().toISOString();
        const issue = {
          projectId,
          number,
          title: req.title,
          state: "open" as const,
          url: `https://github.com/acme/storefront/issues/${number}`,
          labels: req.labels ?? [],
          author: "you",
          body: req.body ?? "",
          comments: 0,
          createdAt: now,
          updatedAt: now,
          closedAt: null,
          sessionIds: [],
        };
        mockIssues.push(issue);
        return delay(issue);
      },
      async triage(projectId, number, req) {
        const issue = mockIssues.find((i) => i.projectId === projectId && i.number === number);
        if (!issue) throw new Error("Issue not found");
        return delay({ issue, decision: req.decision, commentUrl: null, closed: false });
      },
    },
  };
}
