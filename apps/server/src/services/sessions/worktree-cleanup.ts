import { lstat } from "node:fs/promises";
import {
  ACTIVE_SESSION_STATUSES,
  type ArchiveSessionResponse,
  isFactorySession,
  type RawEventEnvelope,
  type Session,
  type SessionStatus,
  type Settings,
  type WorktreeCleanupOutcome,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import type { SandboxService } from "../../execution/sandboxes";
import { badRequest, errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import type { ProjectService } from "../projects/project-service";
import { type RunnerDeps, runnerErrorCode, runnerForSession } from "../runner-port";
import { archivedRoleRefusal, isArchivedRoleSession } from "./archived-role";
import { folderKey, type SessionRepo } from "./repo";
import { StorageService } from "./storage";
import { GiB, StorageMeter } from "./storage-meter";

export interface WorktreeCleanupDeps extends RunnerDeps {
  repo: SessionRepo;
  projects: ProjectService;
  store: EventStore;
  settings: () => Settings;
  home?: string;
  hasLease?: (id: string) => boolean;
  restore?: (id: string) => Promise<void>;
  /** Stops a session (provider turn, queued messages, open approvals) before it is archived. */
  stopSession: (id: string) => Promise<unknown>;
  /** Removes the container of a session that ran in one (`docs/remote-runners.md` §16). */
  sandboxes?: Pick<SandboxService, "release"> &
    Partial<Pick<SandboxService, "inventory" | "power" | "transfer" | "accounts" | "recordFor">>;
  meter?: StorageMeter;
  /** Where a removal that keeps failing is reported (`cleanup_failed`). */
  inbox?: Pick<InboxService, "find" | "put" | "close">;
  /**
   * Waits before trying a removal that failed on a file in use again, one per retry (default
   * `RETRY_DELAYS_MS`). Only once they are used up is the failure reported.
   */
  retryDelaysMs?: readonly number[];
  /** Waits between attempts (tests). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** How often the inactivity sweep runs (default five minutes). */
  intervalMs?: number;
  /** Delay before the first sweep after start (default one minute). */
  initialDelayMs?: number;
  log?: (message: string) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const REMOVE_TIMEOUT_MS = 2 * 60_000;
/**
 * Backoff between attempts at a removal that failed because something held a file: Windows
 * releases files a moment after the process holding them ends, and each attempt ends what
 * still runs in the worktree again.
 */
export const RETRY_DELAYS_MS: readonly number[] = [2_000, 6_000];
/** Runner errors that a later attempt can get past (a file in use, a delete that failed). */
const TRANSIENT = new Set(["worktree_in_use", "remove_failed"]);
/** Sessions that may be using their worktree right now; never cleaned up. */
const IN_USE: ReadonlySet<SessionStatus> = new Set(ACTIVE_SESSION_STATUSES);

const outcome = (
  status: WorktreeCleanupOutcome["status"],
  message: string | null = null,
): WorktreeCleanupOutcome => ({ status, message });

/**
 * Whether the sweep should remove a session's worktree now: an agent session that owns a
 * worktree it is not using. A PR protects its branch independently of the working directory.
 */
export function cleanupDue(session: Session, now: Date, settings: Settings["worktrees"]): boolean {
  if (session.role !== "agent" || !session.projectId) return false;
  if (!session.worktreePath || session.worktreeRemovedAt) return false;
  if (IN_USE.has(session.status) || session.workspace?.pinned) return false;
  if (session.archivedAt) return true;
  if (!settings.cleanup || session.status === "failed" || session.status === "interrupted")
    return false;
  const wait =
    session.pr?.state === "merged" ? settings.mergedMinutes * 60000 : settings.afterDays * DAY_MS;
  return now.getTime() - Date.parse(session.updatedAt) >= wait;
}

/**
 * Sessions over the retained-workspace cap (`Settings.worktrees.maxRetained`), worst first:
 * what a sweep may release to get back under it. One session per local worktree folder,
 * counting every folder still on disk (a folder several sessions share counts once; a
 * sandbox's clone has its own backend cap). Archived and finished work goes before sessions
 * still open, then the least recently used. Never one in use, pinned or protected. Unsaved
 * work isn't judged here: the runner's inspection keeps a worktree with changes (or unknown
 * ignored files), and the sweep moves on to the next one.
 */
export function overRetainedCap(
  sessions: readonly Session[],
  cap: number,
  protectedBy: (s: Session) => string | null,
): Session[] {
  const byFolder = new Map<string, Session>();
  for (const s of sessions) {
    if (!s.worktreePath || s.worktreeRemovedAt) continue;
    if (s.workspace?.backend && s.workspace.backend !== "local") continue;
    if (s.workspace?.owner && s.workspace.owner !== s.id) continue;
    const key = folderKey(s.worktreePath);
    const other = byFolder.get(key);
    if (!other || retentionRank(s) < retentionRank(other)) byFolder.set(key, s);
  }
  const all = [...byFolder.values()].sort(
    (a, b) =>
      retentionRank(a) - retentionRank(b) ||
      a.updatedAt.localeCompare(b.updatedAt) ||
      a.createdAt.localeCompare(b.createdAt),
  );
  const excess = all.length - cap;
  if (excess <= 0) return [];
  return all
    .filter(
      (s) =>
        !IN_USE.has(s.status) && !s.workspace?.pinned && !s.workspace?.releasing && !protectedBy(s),
    )
    .slice(0, excess);
}

/** Archived first (0), then finished sessions (1), then ones still open (2). */
function retentionRank(s: Session): number {
  if (s.archivedAt) return 0;
  return ["completed", "stopped", "failed", "interrupted"].includes(s.status) ? 1 : 2;
}

/** The budget counts as tight at this fraction of it. */
export const PRESSURE_AT = 0.8;
/** Under pressure, releases continue until the total is back to this fraction. */
export const PRESSURE_TARGET = 0.5;

/**
 * What a pressure release judges first, least valuable first: merged work (0), then a branch
 * with a pull request, so pushed work (1), then a session that ended with unmerged work (2),
 * then one still open but idle (3). Running and waiting sessions never get here.
 */
export function pressureRank(s: Session): number {
  if (s.pr?.state === "merged") return 0;
  if (s.pr) return 1;
  if (s.archivedAt || ["completed", "stopped", "failed", "interrupted"].includes(s.status))
    return 2;
  return 3;
}

/**
 * Worktrees a sweep may release under budget pressure, least valuable first: merged work, then
 * pushed branches, then ended sessions with unmerged work, then idle ones, oldest first inside
 * a class. One per folder, never one in use, pinned, being released or protected.
 */
export function pressureOrder(
  sessions: readonly Session[],
  protectedBy: (s: Session) => string | null,
): Session[] {
  const byFolder = new Map<string, Session>();
  for (const s of sessions) {
    if (!s.worktreePath || s.worktreeRemovedAt) continue;
    if (s.workspace?.backend && s.workspace.backend !== "local") continue;
    if (s.workspace?.owner && s.workspace.owner !== s.id) continue;
    if (IN_USE.has(s.status) || s.workspace?.pinned || s.workspace?.releasing) continue;
    if (protectedBy(s)) continue;
    const key = folderKey(s.worktreePath);
    const other = byFolder.get(key);
    if (!other || pressureRank(s) < pressureRank(other)) byFolder.set(key, s);
  }
  return [...byFolder.values()].sort(
    (a, b) =>
      pressureRank(a) - pressureRank(b) ||
      a.updatedAt.localeCompare(b.updatedAt) ||
      a.createdAt.localeCompare(b.createdAt),
  );
}

/**
 * Reserve, inspect and journal a release before asking the runner to remove the checkout.
 */
export class WorktreeCleanup {
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe: (() => void) | undefined;
  /** The sweep running now, shared by everyone who asks meanwhile: a start waits for it. */
  private sweepRun: Promise<string[]> | undefined;
  /** Archived sessions whose user chose to discard uncommitted changes, until removed. */
  private readonly forced = new Set<string>();
  /** Worktrees kept for unsaved work this process already inspected: not inspected again each sweep. */
  private readonly keptChanges = new Set<string>();

  readonly storage: StorageService;
  constructor(readonly deps: WorktreeCleanupDeps) {
    this.storage = new StorageService(this, deps.meter ?? new StorageMeter(deps.home ?? "."));
  }

  /**
   * Stopped conversations may share the restore point. Live users veto release.
   */
  protectedBy(session: Session) {
    const users = session.worktreePath ? this.deps.repo.inFolder(session.worktreePath) : [session];
    for (const other of users) {
      if (other.workspace?.pinned) return "Pinned by a session";
      if (IN_USE.has(other.status) || this.deps.hasLease?.(other.id))
        return "Active work, checks or messages";
      if (
        other.id !== session.id &&
        !other.archivedAt &&
        !other.worktreeRemovedAt &&
        (!["stopped", "completed", "failed"].includes(other.status) || other.worktreePath)
      )
        return "Another session is working in this worktree, so it was kept";
    }
    return null;
  }

  start(): void {
    this.unsubscribe = this.deps.store.subscribe((events) => {
      setImmediate(() => this.onEvents(events));
    });
    const interval = this.deps.intervalMs ?? 5 * 60_000;
    const first = setTimeout(() => {
      void this.sweep();
      this.timer = setInterval(() => void this.sweep(), interval);
      this.timer.unref?.();
    }, this.deps.initialDelayMs ?? 60_000);
    first.unref?.();
    this.timer = first;
  }

  stop(): void {
    this.unsubscribe?.();
    clearTimeout(this.timer);
    clearInterval(this.timer);
  }

  /** Finished factory work should immediately stop consuming compute. No implicit
   * wake or approval of dirty work, even when automatic clean backups are on. */
  async archiveFactory(id: string) {
    const { repo, settings } = this.deps;
    const before = repo.get(id);
    if (!isFactorySession(before) || repo.moving(id)) return;
    if (before.workspace?.backend !== "upstash-box") return this.archive(id);
    if (this.protectedBy(before)) return;
    const result = await this.archive(id);
    const s = repo.get(id);
    if (
      !s.archivedAt ||
      s.workspace?.backend !== "upstash-box" ||
      s.workspace.paused ||
      s.worktreeRemovedAt ||
      !s.runnerId ||
      this.protectedBy(s)
    )
      return result;
    const returning = this.deps.sandboxes?.recordFor?.(s)?.pool?.purpose === "factory";
    if ((returning || settings().worktrees.factoryBoxBackups) && settings().worktrees.cleanup) {
      const saved = await this.storage.act(
        { action: returning ? "return-box" : "backup-box", sessionId: id },
        true,
      );
      if (saved.ok) return saved;
      this.deps.log?.(`Factory Box retained. ${saved.message}`);
    }
    if (!repo.get(id).archivedAt || this.protectedBy(repo.get(id))) return result;
    return this.storage.act({ action: "pause", sessionId: id });
  }

  /**
   * Stop the session if needed, hide it from the sidebar and remove its worktree. A worktree
   * with uncommitted changes is kept unless `force`. Calling it again on an archived session
   * retries a failed removal; a forced archive that failed is finished by the sweep.
   */
  async archive(id: string, opts: { force?: boolean } = {}): Promise<ArchiveSessionResponse> {
    const current = this.deps.repo.get(id);
    if (this.deps.repo.moving(id) || current.workspace?.releasing)
      throw badRequest("Workspace busy", "workspace_busy");
    if (current.role !== "agent") {
      throw badRequest("Only agent sessions can be archived", "not_archivable");
    }
    if (IN_USE.has(current.status) || current.status === "idle") {
      await this.deps.stopSession(id);
    }
    this.deps.repo.update(id, (s) =>
      s.archivedAt ? s : { ...s, archivedAt: this.now().toISOString() },
    );
    const force = opts.force === true;
    if (force) {
      this.forced.add(id);
      this.keptChanges.delete(id);
    }
    // A session in a container has a clone there instead of a worktree: the container goes,
    // unless the clone holds work that exists nowhere else.
    if (this.deps.repo.get(id).workspace?.pinned)
      return { session: this.deps.repo.get(id), worktree: outcome("failed", "Workspace pinned") };
    const archived = this.deps.repo.get(id);
    if (
      !force &&
      this.deps.settings().worktrees.cleanup &&
      archived.branch &&
      !archived.workspace?.paused &&
      this.deps.sandboxes?.recordFor?.(archived)?.pool?.purpose === "personal"
    ) {
      const saved = await this.storage.act({ action: "return-box", sessionId: id }, true);
      return {
        session: this.deps.repo.get(id),
        worktree: outcome(saved.ok ? "removed" : "failed", saved.message),
      };
    }
    const sandbox = await this.deps.sandboxes?.release(this.deps.repo.get(id), { force });
    if (sandbox?.status === "removed") {
      this.clearFailure(id);
      this.deps.repo.workspaceUpdate([id], (s) => ({ ...s, workspace: undefined }));
    }
    const worktree = sandbox ?? (await this.removeWorktree(id, { force }));
    return { session: this.deps.repo.get(id), worktree };
  }

  /**
   * Show an archived session again. Its worktree comes back with the next message. An archived
   * PM or orchestrator conversation stays archived: a newer session holds the role (§8.1).
   */
  unarchive(id: string): Session {
    const current = this.deps.repo.get(id);
    if (isArchivedRoleSession(current)) throw archivedRoleRefusal(current);
    this.forced.delete(id);
    this.keptChanges.delete(id);
    return this.deps.repo.update(id, (s) => (s.archivedAt ? { ...s, archivedAt: null } : s));
  }

  /**
   * Remove a session's worktree through the runner. Refuses while the session (or another live
   * session in the same folder) is in use, and keeps a worktree with uncommitted changes unless
   * `force`. A removal that fails on a file in use is tried again after a short backoff
   * (`retryDelaysMs`), and only a failure that outlasts it is reported (`cleanup_failed`). The
   * runner also cleans up a folder an earlier removal left half-deleted.
   */
  async removeWorktree(
    id: string,
    opts: { force: boolean; save?: boolean },
  ): Promise<WorktreeCleanupOutcome> {
    const session = this.deps.repo.get(id);
    if (!session.worktreePath || session.worktreeRemovedAt) return outcome("none");
    const users = this.deps.repo.inFolder(session.worktreePath).map((s) => s.id);
    if (users.some((s) => this.deps.repo.moving(s))) return outcome("failed", "Workspace is busy");
    return this.deps.repo.exclusive(users, async () => {
      const attempt = await this.removeReserved(id, opts);
      if (attempt.status === "removed") this.keptChanges.delete(id);
      else if (attempt.status === "kept_changes") this.keptChanges.add(id);
      const result = attempt.status === "removed" ? "Workspace released" : attempt.message;
      const history = this.deps.repo.get(id).workspace?.attempts ?? [];
      if (result && history[0]?.result !== result)
        this.deps.repo.workspaceUpdate([id], (s) => ({
          ...s,
          workspace: {
            ...s.workspace,
            attempts: [{ result, at: this.now().toISOString() }, ...history.slice(0, 9)],
          },
        }));
      return attempt;
    });
  }

  private async removeReserved(id: string, opts: { force: boolean; save?: boolean }) {
    const delays = this.deps.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      const result = await this.tryRemove(id, opts);
      if (!result.failure) return result.outcome;
      const { session, error } = result.failure;
      const delay = delays[attempt];
      if (delay !== undefined && TRANSIENT.has(runnerErrorCode(error) ?? "")) {
        await this.sleep(delay);
        continue;
      }
      const message = errorMessage(error);
      this.deps.log?.(`worktree cleanup: could not remove ${session.worktreePath}: ${message}`);
      this.reportFailure(session, message);
      return result.outcome;
    }
  }

  /** One attempt at `removeWorktree`; a runner error comes back as `failure`, unreported. */
  private async tryRemove(
    id: string,
    opts: { force: boolean; save?: boolean },
  ): Promise<{
    outcome: WorktreeCleanupOutcome;
    failure?: { session: Session; error: unknown };
  }> {
    const done = (o: WorktreeCleanupOutcome) => ({ outcome: o });
    const session = this.deps.repo.get(id);
    if (!session.worktreePath || session.worktreeRemovedAt || !session.projectId) {
      return done(outcome("none"));
    }
    if (IN_USE.has(session.status)) {
      return done(outcome("failed", "The session is still working; stop it first"));
    }
    const protectedBy = this.protectedBy(session);
    if (protectedBy) return done(outcome("failed", protectedBy));
    let repoPath: string;
    try {
      repoPath = this.deps.projects.get(session.projectId).path;
    } catch {
      return done(outcome("none"));
    }
    // The worktree lives with the runner that made it: the session's own.
    const runner = runnerForSession(this.deps, id);
    if (!runner.isConnected()) {
      const name = runner.describe?.() ?? "The runner";
      return done(outcome("failed", `${name} is not connected; cleanup will retry later`));
    }
    let discarded = false;
    const { repo } = this.deps;
    const occupants = repo
      .inFolder(session.worktreePath)
      .filter(
        (s) =>
          s.id === id ||
          (!s.worktreePath && s.role === "agent" && s.projectId === session.projectId),
      );
    const users = occupants.map((s) => s.id);
    try {
      const path = session.worktreePath;
      if ((await runner.request({ name: "workspace.busy", path, sessionIds: users })).busy)
        return done(outcome("failed", "A terminal or browser is open"));
      const check = await runner.request(
        {
          name: "workspace.inspect",
          sessionId: id,
          repoPath,
          path,
          branch: session.branch,
          users,
          reserve: opts.save ? "save" : "clean",
        },
        REMOVE_TIMEOUT_MS,
      );
      if (check.blocker) return done(outcome("failed", check.blocker));
      if (!opts.force && !check.recovery)
        return done(
          outcome("kept_changes", "The worktree has uncommitted changes, so it was kept"),
        );
      if (this.protectedBy(repo.get(id)) || repo.inFolder(path).some((s) => !users.includes(s.id)))
        return done(outcome("failed", "Workspace in use"));
      repo.workspaceUpdate(users, (s) => ({
        ...s,
        workspace: { ...s.workspace, owner: id, releasing: true, recovery: check.recovery },
      }));
      for (const sessionId of users)
        await runner.request({ name: "session.stop", sessionId }, 15000).catch(() => undefined);
      if (this.protectedBy(repo.get(id))) throw new Error("Session became active");
      const result = await runner.request(
        {
          name: "workspace.remove",
          repoPath,
          path,
          force: opts.force,
          expected: check.recovery,
          users,
        },
        REMOVE_TIMEOUT_MS,
      );
      discarded = result.discardedChanges === true;
    } catch (error) {
      if (repo.get(id).workspace?.releasing) await this.reconcile(repo.get(id));
      const message = errorMessage(error);
      if (runnerErrorCode(error) === "worktree_dirty" || /modified or untracked/.test(message)) {
        return done(
          outcome("kept_changes", "The worktree has uncommitted changes, so it was kept"),
        );
      }
      return { outcome: outcome("failed", message), failure: { session, error } };
    }
    repo.workspaceUpdate(users, (s) => ({
      ...s,
      worktreeRemovedAt: this.now().toISOString(),
      workspace: { ...s.workspace, releasing: false },
    }));
    this.storage.meter.release(session.worktreePath);
    this.forced.delete(id);
    this.clearFailure(id);
    this.deps.log?.(`worktree cleanup: removed ${session.worktreePath}`);
    return done(outcome("removed", discarded ? "Its uncommitted changes were discarded" : null));
  }

  private sleep(ms: number): Promise<void> {
    if (this.deps.sleep) return this.deps.sleep(ms);
    return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
  }

  /** Resolve a crash between recording the intent and acknowledging the rename. */
  private async reconcile(s: Session) {
    const { repo } = this.deps;
    if (!s.worktreePath || !s.workspace?.releasing) return;
    const missing = await lstat(s.worktreePath).then(
      () => false,
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return true;
        throw e;
      },
    );
    const ids = repo
      .inFolder(s.worktreePath)
      .filter((o) => o.workspace?.owner === s.id && o.workspace.releasing)
      .map((o) => o.id);
    if (ids.length)
      repo.workspaceUpdate(ids, (o) => ({
        ...o,
        ...(missing ? { worktreeRemovedAt: this.now().toISOString() } : {}),
        workspace: { ...o.workspace, releasing: false },
      }));
  }
  async sweep(): Promise<string[]> {
    // A sweep already running is shared, not skipped: a start under pressure waits for it
    // (and for the releases it makes) instead of giving up on a stale total.
    this.sweepRun ??= this.runSweep().finally(() => {
      this.sweepRun = undefined;
    });
    return this.sweepRun;
  }

  private async runSweep(): Promise<string[]> {
    const removed: string[] = [];
    try {
      const now = this.now();
      const settings = this.deps.settings().worktrees;
      // Judge pressure by a fresh total, and keep it current through the releases below:
      // each removal takes its measured size off it (`StorageMeter.release`).
      if (this.deps.home) await this.storage.meter.refresh();
      for (const s of this.deps.repo.workspaceSessions()) {
        if ((s.workspace?.owner && s.workspace.owner !== s.id) || this.deps.repo.moving(s.id))
          continue;
        try {
          if (s.workspace?.releasing && s.workspace.backend === "upstash-box") {
            await this.deps.sandboxes?.transfer?.reconcile(this.deps.repo, s);
            continue;
          }
          if (s.workspace?.releasing) await this.reconcile(s);
          if (
            settings.retireBranches &&
            s.workspace?.generated &&
            !s.workspace.retired &&
            s.worktreeRemovedAt &&
            s.pr?.state === "merged" &&
            now.getTime() - Date.parse(s.worktreeRemovedAt) > settings.branchDays * DAY_MS
          )
            await this.storage.act({ sessionId: s.id, action: "retire" });
          if (
            s.workspace?.backend &&
            s.workspace.backend !== "local" &&
            !s.workspace.paused &&
            !s.workspace.dormant &&
            !s.worktreeRemovedAt &&
            !this.protectedBy(s) &&
            now.getTime() - Date.parse(s.updatedAt) >= settings.idleMinutes * 60000
          )
            await this.storage.act({ sessionId: s.id, action: "pause" });
        } catch (error) {
          this.deps.log?.(`Storage check: ${errorMessage(error)}`);
        }
      }
      if (!this.deps.runner.isConnected()) return removed;
      for (const session of this.deps.repo.withWorktrees()) {
        if (!cleanupDue(session, now, settings)) continue;
        const force = Boolean(session.archivedAt) && this.forced.has(session.id);
        const result = await this.removeWorktree(session.id, { force });
        if (result.status === "removed") removed.push(session.id);
      }
      // The due policy has no count: a home that keeps working can keep any number of
      // checkouts. `maxRetained` bounds local workspaces like retained runners, releasing the
      // worst first. A worktree kept for unsaved work is skipped until someone retries it.
      if (settings.cleanup) {
        const over = overRetainedCap(this.deps.repo.withWorktrees(), settings.maxRetained, (s) =>
          this.keptChanges.has(s.id) ? "Unsaved changes" : this.protectedBy(s),
        );
        for (const session of over) {
          const result = await this.removeWorktree(session.id, { force: false });
          if (result.status === "removed") removed.push(session.id);
        }
        removed.push(...(await this.releaseUnderPressure(settings)));
      }
    } catch (error) {
      this.deps.log?.(`worktree cleanup failed: ${errorMessage(error)}`);
    }
    return removed;
  }

  /**
   * When the budget is nearly full (or already blocks a start), release the least valuable
   * worktrees until it is back to half of it: merged work first, then pushed branches, then
   * ended sessions, oldest first. Idle open sessions only go once the budget is actually
   * reached. A dirty worktree is kept by the runner's inspection, and the sweep moves on.
   */
  private async releaseUnderPressure(policy: Settings["worktrees"]): Promise<string[]> {
    const meter = this.storage.meter;
    const budget = policy.budgetGiB * GiB;
    const used = meter.usedBytes();
    if (used < budget * PRESSURE_AT && !(await meter.blocked(policy))) return [];
    const target = budget * PRESSURE_TARGET;
    const hard = used >= budget;
    const removed: string[] = [];
    const candidates = pressureOrder(this.deps.repo.withWorktrees(), (s) =>
      this.keptChanges.has(s.id) ? "Unsaved changes" : this.protectedBy(s),
    );
    for (const session of candidates) {
      if (meter.usedBytes() <= target) break;
      if (!hard && pressureRank(session) >= 3) break;
      const result = await this.removeWorktree(session.id, { force: false });
      if (result.status === "removed") removed.push(session.id);
    }
    return removed;
  }

  /**
   * Clean up the worktrees, and the containers, of an archived project's sessions that are not
   * in use. A container kept because its clone holds work that exists nowhere else, or that
   * couldn't be checked, is listed in `kept` and in the inbox, one item per session.
   */
  async cleanProject(
    projectId: string,
  ): Promise<{ removed: string[]; kept: Array<{ sessionId: string; message: string | null }> }> {
    const removed: string[] = [];
    const kept: Array<{ sessionId: string; message: string | null }> = [];
    for (const session of this.deps.repo.agentsOf(projectId)) {
      if (IN_USE.has(session.status) || session.workspace?.pinned) continue;
      const sandbox = await this.deps.sandboxes?.release(session, { force: false });
      if (sandbox?.status === "removed") {
        removed.push(session.id);
        this.deps.repo.workspaceUpdate([session.id], (s) => ({ ...s, workspace: undefined }));
        this.clearFailure(session.id);
      } else if (sandbox && sandbox.status !== "none") {
        kept.push({ sessionId: session.id, message: sandbox.message });
        this.reportKeptContainer(session, sandbox);
      }
      if (sandbox || !session.worktreePath || session.worktreeRemovedAt) continue;
      const result = await this.removeWorktree(session.id, { force: false });
      if (result.status === "removed") removed.push(session.id);
    }
    return { removed, kept };
  }

  /** A project archive kept a session's container: say why in the inbox (`cleanup_failed`). */
  private reportKeptContainer(session: Session, result: WorktreeCleanupOutcome): void {
    const unpushed = result.status === "kept_changes";
    this.putCleanupItem(session, {
      title: `Kept the container of ${session.title ?? session.purpose}`,
      body: `${result.message ?? "Its container couldn't be removed."}\n\n${
        unpushed
          ? "Push the branch from the session, then try again to remove the container. To delete this work instead, try again and choose Delete anyway."
          : "Try again once the container can be reached."
      }`,
      notify: unpushed ? "needs_you" : "failure",
    });
  }

  private onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (e.type !== "project.archived") continue;
      const projectId = (e.payload as { projectId?: unknown }).projectId;
      if (typeof projectId === "string") {
        void this.cleanProject(projectId).catch((error: unknown) =>
          this.deps.log?.(`worktree cleanup for project ${projectId}: ${errorMessage(error)}`),
        );
      }
    }
  }

  /**
   * Put a failed removal in the inbox (`cleanup_failed`), so it can't go unnoticed while the
   * sweep keeps retrying. One item per session: updated when the reason changes, reopened
   * after an earlier one was resolved, and left alone once the user dismissed it.
   */
  private reportFailure(session: Session, message: string): void {
    this.putCleanupItem(session, {
      title: `Couldn't remove the worktree: ${session.title ?? session.purpose}`,
      body: `${message}\n\nCodeDen tries again every five minutes; archive the session again to retry now.`,
      notify: "failure",
    });
  }

  /** Put or update a session's `cleanup_failed` item; one the user dismissed stays dismissed. */
  private putCleanupItem(
    session: Session,
    item: { title: string; body: string; notify: "failure" | "needs_you" },
  ): void {
    const inbox = this.deps.inbox;
    if (!inbox) return;
    const id = cleanupInboxId(session.id);
    const existing = inbox.find(id);
    const { title, body, notify } = item;
    if (
      existing?.status === "dismissed" ||
      (existing?.status === "open" && existing.body === body)
    ) {
      return;
    }
    const now = this.now().toISOString();
    inbox.put({
      id,
      kind: "cleanup_failed",
      status: "open",
      priority: "normal",
      notify,
      title,
      body,
      projectId: session.projectId,
      sessionId: session.id,
      threadId: session.rootThreadId,
      itemId: null,
      requestId: null,
      issue: session.issue,
      pr: session.pr,
      automationRunId: session.automationRunId,
      createdAt: existing?.status === "open" ? existing.createdAt : now,
      updatedAt: now,
      resolvedAt: null,
      resolution: null,
    });
  }

  /** The worktree is gone: resolve its open `cleanup_failed` item. */
  private clearFailure(sessionId: string): void {
    const item = this.deps.inbox?.find(cleanupInboxId(sessionId));
    if (item?.status === "open") this.deps.inbox?.close(item, "resolved", { removed: true });
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

/** The inbox item reporting that a session's worktree could not be removed. */
export function cleanupInboxId(sessionId: string): string {
  return `inbox:${sessionId}:worktree-cleanup`;
}
