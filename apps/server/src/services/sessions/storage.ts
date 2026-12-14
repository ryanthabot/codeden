import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  Session,
  StorageReport,
  StorageRow,
  WorkspaceAction,
  WorkspaceResult,
} from "@codeden/contracts";
import { BackendError } from "../../execution/backend";
import { BOX_BACKUP_LIMIT } from "../../execution/box-backups";
import { runnerForSession } from "../runner-port";
import { free, inventory, type StorageMeter } from "./storage-meter";
import type { WorktreeCleanup } from "./worktree-cleanup";

const git = promisify(execFile);
const ok = (message: string): WorkspaceResult => ({ ok: true, message });
const fail = (message: string): WorkspaceResult => ({ ok: false, message });
const key = (dir: string) =>
  process.platform === "win32" ? resolve(dir).toLowerCase() : resolve(dir);
function inventoryPath(home: string, path: string) {
  const base = key(join(home, "wt"));
  const file = key(path);
  return (
    file.startsWith(base + (process.platform === "win32" ? "\\" : "/")) &&
    file.slice(base.length + 1).split(/[\\/]/).length === 2
  );
}
export class StorageService {
  private pending?: Promise<StorageReport>;
  constructor(
    private readonly cleanup: WorktreeCleanup,
    readonly meter: StorageMeter,
  ) {}
  private get deps() {
    return this.cleanup.deps;
  }
  async row(s: Session, measure = true): Promise<StorageRow> {
    const { repo, projects } = this.deps;
    const policy = this.deps.settings().worktrees;
    const due =
      s.pr?.state === "merged" ? policy.mergedMinutes * 60000 : policy.afterDays * 86400000;
    const path = s.worktreePath ?? s.cwd;
    const row: StorageRow = {
      sessionId: s.id,
      title: s.title ?? s.purpose,
      projectId: s.projectId,
      path,
      backend: s.workspace?.backend ?? "local",
      branch: s.branch,
      lastUsed: s.updatedAt,
      pinned: !!s.workspace?.pinned,
      attempts: s.workspace?.attempts,
      retired: !!s.workspace?.retired,
      retirable: !!(
        s.workspace?.generated &&
        s.pr?.state === "merged" &&
        !s.workspace?.retired &&
        !s.workspace?.recovery?.tree
      ),
      state: "retained",
      reason: "Within retention window",
      login: s.status === "queued" ? s.workspace?.waiting?.login : undefined,
      bytes: 0,
      singleLinkBytes: 0,
      recovery: s.workspace?.recovery,
      dueAt: policy.cleanup ? new Date(Date.parse(s.updatedAt) + due).toISOString() : null,
    };
    const state = (state: StorageRow["state"], reason: string) => ({ ...row, state, reason });
    if (s.status === "queued" && s.workspace?.paused && s.workspace.waiting)
      return state("paused", s.workspace.waiting.reason);
    if (s.status === "queued" && s.workspace?.waiting && s.runnerId)
      return state("active", s.workspace.waiting.reason);
    if (s.workspace?.releasing) return state("blocked", "Verifying workspace release");
    if (s.worktreeRemovedAt)
      return state(
        "saved",
        s.workspace?.backup ? "Verified Git bundle on server" : "Saved revision available",
      );
    const held = this.cleanup.protectedBy(s);
    if (row.backend !== "local")
      return s.workspace?.paused
        ? state("paused", "Disk retained")
        : state(held ? "active" : "retained", held ?? "Runner connected");
    if (!s.projectId || !s.worktreePath) return state("blocked", "External checkout");
    try {
      if (!inventoryPath(this.meter.home, path)) return state("blocked", "Outside CodeDen storage");
      if (measure) {
        Object.assign(row, await this.meter.size(path));
        row.pending = this.meter.unknownSize(path) || undefined;
      }
      if (held) return state("active", held);
      const users = repo.inFolder(path).map((a) => a.id);
      const runner = runnerForSession(this.deps, s.id);
      if (!runner.isConnected()) return state("blocked", "Runner offline");
      if ((await runner.request({ name: "workspace.busy", path, sessionIds: users })).busy)
        return state("active", "Open terminal or browser");
      const check = await runner.request(
        {
          name: "workspace.inspect",
          repoPath: projects.get(s.projectId).path,
          path,
          users,
          sessionId: s.id,
          branch: s.branch,
        },
        120000,
      );
      if (check.blocker) return state("blocked", check.blocker);
      if (check.changes) return state("changes", "Local changes need review");
      return state("ready", s.pr?.state === "merged" ? "Merged and clean" : "Clean checkout");
    } catch {
      return state("blocked", "Could not inspect this checkout");
    }
  }
  report() {
    this.pending ??= this.scan().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async scan(): Promise<StorageReport> {
    const home = this.meter.home;
    const { repo, projects } = this.deps;
    const rows: StorageRow[] = [];
    const all = repo.workspaceSessions();
    const paths = new Set(
      all
        .filter((s) => s.worktreePath && !s.worktreeRemovedAt)
        .map((s) => key(s.worktreePath as string)),
    );
    const unknown = (await inventory(home)).filter((dir) => !paths.has(key(dir)));
    let branches = 0,
      checkpoints = 0;
    const common = new Set<string>();
    for (const p of projects.list({ includeArchived: true })) {
      if (!p.isGitRepo) continue;
      const opts = { cwd: p.path, windowsHide: true, timeout: 8000, maxBuffer: 16000000 };
      try {
        const { stdout } = await git(
          "git",
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          opts,
        );
        if (common.has(stdout)) continue;
        common.add(stdout);
        const refs = await git(
          "git",
          [
            "for-each-ref",
            "--format=%(refname)",
            "refs/heads/codeden/",
            "refs/codeden/checkpoints/",
          ],
          opts,
        );
        for (const line of refs.stdout.split("\n")) {
          if (line.startsWith("refs/heads/")) branches++;
          if (line.startsWith("refs/codeden/")) checkpoints++;
        }
      } catch {
        /* An offline project is never a deletion candidate. */
      }
    }
    for (const s of all) {
      if (s.workspace?.dormant) continue;
      if (s.workspace?.owner && s.workspace.owner !== s.id) continue;
      if (!s.worktreePath && (!s.workspace?.backend || s.workspace.backend === "local")) continue;
      if (s.worktreeRemovedAt && !s.workspace?.recovery) continue;
      rows.push(await this.row(s));
    }
    const extra = await this.deps.sandboxes?.inventory?.().catch(() => null);
    unknown.push(...(extra?.unknown ?? []));
    const trash = join(home, "wt", ".trash");
    const artifacts = join(home, "artifacts");
    const backups = join(home, "box-backups");
    const [trashSize, artifactSize, backupSize] = await Promise.all([
      this.meter.size(trash),
      this.meter.size(artifacts),
      this.meter.size(backups),
    ]);
    const measuredPaths = [
      ...rows.filter((r) => r.backend === "local" && r.state !== "saved").map((r) => r.path),
      trash,
      artifacts,
      backups,
    ];
    const measuring = measuredPaths.some((p) => this.meter.pendingSize(p));
    return {
      rows,
      recentReleases: all
        .flatMap((s) =>
          s.worktreeRemovedAt && !s.workspace?.owner
            ? [
                {
                  sessionId: s.id,
                  at: s.worktreeRemovedAt,
                  title: s.title ?? s.purpose,
                  backedUp: !!s.workspace?.backup,
                },
              ]
            : [],
        )
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 10),
      branches,
      checkpoints,
      freeBytes: await free(home),
      unknown,
      databaseBytes: await stat(join(home, "codeden.db")).then(
        (s) => s.size,
        () => 0,
      ),
      trashBytes: trashSize.bytes,
      artifactBytes: artifactSize.bytes,
      backupBytes: backupSize.bytes,
      measuring,
      boxes: extra?.boxes,
      accounts: this.deps.sandboxes?.accounts?.list(this.deps.repo, extra?.live),
      usage: extra?.usage ?? [],
    };
  }
  async act(
    { sessionId: id, action }: WorkspaceAction,
    cleanOnly = false,
  ): Promise<WorkspaceResult> {
    const { repo, projects, restore, sandboxes } = this.deps;
    const s = repo.get(id);
    if (s.workspace?.owner && s.workspace.owner !== id) return fail("Use the original workspace");
    if (repo.moving(id) || s.workspace?.releasing) return fail("Workspace busy");
    if (action === "pin" || action === "unpin") {
      repo.workspaceUpdate([id], (s) => ({
        ...s,
        workspace: { ...s.workspace, pinned: action === "pin" },
      }));
      return ok(action === "pin" ? "Workspace pinned" : "Pin removed");
    }
    if (action === "backup-box" || action === "return-box") {
      const returning = action === "return-box";
      const transfer = sandboxes?.transfer;
      if (
        !transfer ||
        s.role !== "agent" ||
        !s.projectId ||
        s.workspace?.backend !== "upstash-box" ||
        this.cleanup.protectedBy(s)
      )
        return fail("Select an idle, unpinned Box task.");
      try {
        await repo.exclusive([id], async () => {
          const limit = await this.meter.blocked(this.deps.settings().worktrees, BOX_BACKUP_LIMIT);
          if (limit) throw new BackendError(`${limit}. Allow 64 MiB of space for a Box backup.`);
          await transfer.release(
            repo,
            s,
            () => !!this.cleanup.protectedBy(repo.get(id)),
            () => this.deps.stopSession(id),
            cleanOnly,
            returning,
          );
        });
        return ok(
          returning
            ? "Box returned. Verified Git backup kept on the server."
            : "Box removed. Verified Git backup kept on the server.",
        );
      } catch (error) {
        await transfer.reconcile(repo, repo.get(id)).catch(() => undefined);
        if (repo.get(id).worktreeRemovedAt)
          return ok("Workspace released. Verified backup kept. Check Box status before reuse.");
        return fail(
          error instanceof BackendError
            ? error.message
            : "Could not confirm Box release. Check server storage and runner status.",
        );
      } finally {
        this.meter.invalidate(join(this.meter.home, "box-backups"));
      }
    }
    if (action === "restore" && s.worktreeRemovedAt && s.workspace?.backup && restore) {
      try {
        await restore(id);
        return ok("Restored Git workspace on a new Box.");
      } catch (error) {
        return fail(
          error instanceof BackendError
            ? error.message
            : "Restore failed. Check runner limits and project placement. The backup is retained.",
        );
      }
    }
    if (action === "wake" || action === "pause") {
      if (s.worktreeRemovedAt) return fail("Restore the saved workspace first.");
      if (!sandboxes?.power || !s.workspace?.backend || s.workspace.backend === "local")
        return fail("No sandbox");
      if (action === "pause" && this.cleanup.protectedBy(s)) return fail("Workspace in use");
      return repo.exclusive([id], async () => {
        await sandboxes.power?.(s, action === "wake");
        repo.workspaceUpdate([id], (r) => ({
          ...r,
          workspace: {
            ...r.workspace,
            paused: action === "pause",
            ...(action === "wake" && r.workspace?.waiting?.login
              ? { waiting: undefined, loginSince: undefined }
              : {}),
          },
        }));
        return ok(action === "pause" ? "Runner paused" : "Runner ready");
      });
    }
    if (!s.worktreePath || !s.projectId) return fail("No owned worktree");
    if (action === "restore" && restore && s.worktreeRemovedAt) {
      await restore(id);
      this.meter.invalidate(s.worktreePath);
      return ok("Restored saved revision");
    }
    if (this.cleanup.protectedBy(s)) return fail("Pinned or in use");
    if (action === "retire") {
      const r = s.workspace?.recovery;
      const project = projects.get(s.projectId);
      if (
        !r ||
        !s.workspace?.generated ||
        s.workspace.retired ||
        !s.worktreeRemovedAt ||
        s.pr?.state !== "merged" ||
        s.branch === project.defaultBranch ||
        r.tree ||
        s.branch === s.baseBranch
      )
        return fail("Only managed, merged and released branches qualify");
      if (
        repo
          .agentsOf(project.id)
          .some(
            (o) =>
              o.id !== id &&
              o.branch === s.branch &&
              (!o.worktreeRemovedAt || o.pr?.state === "open" || o.pr?.state === "draft"),
          )
      )
        return fail("Another session still needs the branch");
      const path = s.worktreePath;
      return repo.exclusive([id], async () => {
        const check = await runnerForSession(this.deps, id).request({
          name: "workspace.inspect",
          sessionId: id,
          path,
          branch: s.branch,
          repoPath: project.path,
          retire: r,
          users: [],
        });
        if (check.blocker) return fail(check.blocker);
        repo.workspaceUpdate([id], (s) => ({ ...s, workspace: { ...s.workspace, retired: true } }));
        return ok("Local branch retired. Recovery reference kept.");
      });
    }
    if (s.worktreeRemovedAt || action === "restore") return fail("Checkout state changed");
    if (action === "finish") await this.deps.stopSession(id);
    const result = await this.cleanup.removeWorktree(id, { force: false, save: action === "save" });
    return result.status === "removed"
      ? ok("Workspace released. Conversation kept.")
      : fail(result.message ?? "Could not release");
  }
}
