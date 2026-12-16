import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type McpServerConfig,
  type Project,
  type Session,
  SessionOptions,
  type TokenSaverSettings,
  tokenSaverLevel,
  type UserInput,
  type WorkspaceRequest,
} from "@codeden/contracts";
import { remoteEnv } from "../../execution/limits";
import type { SandboxService } from "../../execution/sandboxes";
import { codedenSystemPrompt, MCP_SERVER_NAME } from "../../mcp/prompt";
import type { McpTokenStore } from "../../mcp/tokens";
import type { ArtifactService } from "../artifacts";
import { errorMessage, RunnerLoginRequired, ServiceError } from "../errors";
import type { GitBroker } from "../git-broker";
import type { InboxService } from "../inbox-service";
import type { ProjectService } from "../projects/project-service";
import { findModel, resolveModel } from "../providers/model-choice";
import {
  clonesWorkspaces,
  type RunnerDeps,
  type RunnerPort,
  runnerErrorCode,
  runnerForSession,
  runnerUnavailable,
} from "../runner-port";
import { type PreparedWorkspace, prepareCloneWorkspace } from "./clone-workspace";
import { slugWords } from "./conflicts";
import type { ForkStart } from "./fork";
import { withHandoffBrief } from "./handoff";
import { ownBranch } from "./own-branch";
import type { SessionRepo } from "./repo";
import { withSetupNote } from "./setup-failure";
import { seenSetups, settleSetup } from "./setup-gate";
import { clearStartStep, setStartStep } from "./start-progress";
import { StartSlots } from "./start-slots";
import { tokenSaverNote } from "./token-saver";
import { TurnLimitError, type TurnSlots, type TurnWait, unlimitedTurnSlots } from "./turn-slots";
import { setUnanswered, unansweredCode } from "./unanswered-start";

export interface LauncherDeps extends RunnerDeps {
  repo: SessionRepo;
  projects: ProjectService;
  inbox: InboxService;
  /**
   * CodeDen's data directory (§6), sent with every session so the agent's policy guards the
   * credential files in it (`SessionOptions.codedenHome`, §15).
   */
  home: string;
  /**
   * Where each session's artifacts live: its folder is sent with it, so the agent may read its
   * own screenshots without asking (`SessionOptions.artifactsDir`, §11.2).
   */
  artifacts?: Pick<ArtifactService, "sessionDir">;
  /** `<home>/wt`: worktrees live in `wt/<project>/<session>` (§6). */
  worktreesDir: string;
  /** `<home>/orchestrator`: the orchestrator's working directory (§8.1). */
  orchestratorDir: string;
  /** Issues the per-session MCP token handed to the agent (§8.3). */
  tokens: McpTokenStore;
  log?: (message: string) => void;
  /** How long to wait for the runner before failing a start. */
  connectTimeoutMs?: number;
  /** Clone URLs and brokered credentials for runners that don't share this disk (§9). */
  git?: GitBroker;
  /** Sandboxes for projects whose sessions run in containers (`docs/remote-runners.md` §8). */
  beforeAllocate?: () => Promise<void>;
  allocated?: (path: string) => void;
  sandboxes?: Pick<SandboxService, "wants" | "place" | "release" | "target"> &
    Partial<Pick<SandboxService, "deviceCredentials" | "power" | "recordFor">>;
  /** The token saver settings (`Settings.tokenSaver`, #602); absent means off. */
  tokenSaver?: () => TokenSaverSettings;
  /**
   * How many sessions may open at once per runner (#5). Shared with the utility jobs, which
   * yield while the machine is busy.
   */
  startSlots?: StartSlots;
  /**
   * The turns running at once across every project (issue #4). A start that begins a turn takes
   * one; without it, starts are not limited by turns.
   */
  turnSlots?: TurnSlots;
}

/**
 * A fork's start (§9): its worktree branches from the source's branch (`WorkspaceRequest.baseRef`),
 * then gets the source's latest checkpoint as uncommitted changes; its pull request still
 * targets the source's base branch.
 */
export interface LaunchFork {
  /** The branch the fork's pull request targets (the source's base branch). */
  baseBranch: string | null;
  /** The source's latest checkpoint; omitted when it has none yet. */
  restoreCheckpoint?: { sessionId: string; index: number };
}

/** What a start needs: the first input, the workspace to prepare and, for a fork, its plan. */
export interface LaunchOptions {
  input?: UserInput;
  workspace: WorkspaceRequest;
  fork?: LaunchFork;
  /** Starts tried before this one (a queued retry), for its backoff while the runner is away. */
  attempts?: number;
}

const PREPARE_TIMEOUT_MS = 10 * 60_000;
/**
 * How long the server waits for `session.start`. It outlasts the provider's own start limits
 * (20 s, then one longer 60 s wait on an overloaded machine, `OPENCODE_START_TIMEOUT_MS`), so a
 * merely slow start is never reported as a failed run (#5).
 */
const START_TIMEOUT_MS = 3 * 60_000;
/**
 * `session.start` refusals after which no provider process of the session runs on the runner:
 * it was neither hosted nor being opened (those answer `session_exists`), and this open failed.
 */
const NOTHING_RUNS = new Set(["open_failed", "unknown_provider"]);

/**
 * Starts sessions on their runner (the one in `sessions.runnerId`, else the home runner):
 * prepares the workspace (`workspace.prepare`), then opens the provider session
 * (`session.start`). Failures mark the session failed and raise a `run_failed` inbox item
 * instead of throwing, since starts run in the background.
 */
export class SessionLauncher {
  private readonly slots: StartSlots;
  private readonly turns: TurnSlots;

  constructor(private readonly deps: LauncherDeps) {
    this.slots = deps.startSlots ?? new StartSlots();
    this.turns = deps.turnSlots ?? unlimitedTurnSlots();
  }

  /**
   * Start a new session in the background: failures mark it failed (see `start`). A start the
   * runner didn't answer is recorded as such (`unanswered-start.ts`): the session may still open.
   */
  async launch(sessionId: string, opts: LaunchOptions): Promise<void> {
    try {
      await this.start(sessionId, opts);
    } catch (error) {
      // A runner that is draining (an upgrade or shutdown is finishing its turns) or not
      // connected yet takes no new work. The start waits in the queue for it, with backoff,
      // instead of failing: the runner comes back and the session starts then (#27).
      const runnerCode =
        runnerErrorCode(error) ?? (error instanceof ServiceError ? error.code : undefined);
      if (!opts.fork && (runnerCode === "draining" || runnerCode === "runner_unavailable")) {
        this.waitForRunner(sessionId, opts, runnerCode);
        return;
      }
      if (
        !opts.fork &&
        error instanceof ServiceError &&
        ["runner_limit", "workspace_limit", "backend_unavailable", "runner_login"].includes(
          error.code,
        ) &&
        error.status === 503
      ) {
        const repo = this.deps.repo;
        const current = repo.get(sessionId);
        if (current.status !== "starting") return;
        let expired = false;
        if (error instanceof RunnerLoginRequired && current.runnerId) {
          const since = current.workspace?.loginSince;
          if (since && Date.now() - Date.parse(since) > 15 * 60000) {
            const paused = await this.deps.sandboxes?.power?.(current, false).then(
              () => true,
              () => false,
            );
            expired = !!paused;
          }
        }
        repo.setStartMeta(sessionId, (m) => ({
          ...defaultMeta(opts.workspace),
          ...m,
          pending: { workspace: opts.workspace, input: opts.input },
        }));
        repo.update(sessionId, (s) => ({
          ...s,
          status: "queued",
          workspace: {
            ...s.workspace,
            ...(expired ? { paused: true } : {}),
            loginSince:
              !expired && error instanceof RunnerLoginRequired
                ? (s.workspace?.loginSince ?? new Date().toISOString())
                : undefined,
            waiting: {
              reason: expired
                ? "Sign-in paused. Resume this Box to continue with the original request."
                : error.message,
              retryAt: new Date(
                Date.now() + (error instanceof RunnerLoginRequired ? 15000 : 60000),
              ).toISOString(),
              ...(error instanceof RunnerLoginRequired ? { login: error.login } : {}),
            },
          },
        }));
        return;
      }
      const code = unansweredCode(error);
      if (code) setUnanswered(this.deps.repo, sessionId, { code, at: new Date().toISOString() });
      this.fail(sessionId, "start", error);
    }
  }

  /**
   * The runner can't take the start now (it is draining for a restart, or not connected): keep
   * the start in the queue and try again with exponential backoff (2 s to 30 s). The session
   * says why it waits, and the queue starts it once the runner is ready (#27). It is the same
   * session, so a retry never makes a second one.
   */
  private waitForRunner(sessionId: string, opts: LaunchOptions, code: string): void {
    const { repo } = this.deps;
    const current = repo.find(sessionId);
    if (current?.session.status !== "starting") return;
    const attempts = opts.attempts ?? current.startMeta?.pending?.attempts ?? 0;
    const delayMs = Math.min(2000 * 2 ** attempts, 30_000);
    const reason =
      code === "draining"
        ? "The runner is restarting. This session starts automatically when it is ready."
        : "Waiting for the runner to connect. This session starts automatically when it is ready.";
    repo.setStartMeta(sessionId, (m) => ({
      ...defaultMeta(opts.workspace),
      ...m,
      pending: { workspace: opts.workspace, input: opts.input, attempts: attempts + 1 },
    }));
    repo.update(sessionId, (s) => ({
      ...s,
      status: "queued",
      workspace: {
        ...s.workspace,
        waiting: { reason, retryAt: new Date(Date.now() + delayMs).toISOString() },
      },
    }));
    this.deps.log?.(`session ${sessionId}: runner ${code}; retrying in ${delayMs} ms`);
  }

  /**
   * Every shared turn slot is taken (or memory is below the reserve): the start waits in the
   * session queue, saying why and its place in line, and is retried when a slot frees or at
   * `retryAt` (issue #4). It is the same session, keeping its pending input and workspace, so a
   * restart resumes it too.
   */
  private waitForTurn(sessionId: string, opts: LaunchOptions, wait: TurnWait): void {
    const { repo } = this.deps;
    const current = repo.find(sessionId);
    if (current?.session.status !== "starting") return;
    repo.setStartMeta(sessionId, (m) => ({
      ...defaultMeta(opts.workspace),
      ...m,
      pending: { workspace: opts.workspace, input: opts.input, attempts: m?.pending?.attempts },
    }));
    repo.update(sessionId, (s) => ({
      ...s,
      status: "queued",
      workspace: {
        ...s.workspace,
        waiting: {
          code: "turn",
          reason: wait.reason,
          position: wait.position,
          retryAt: new Date(Date.now() + 5000).toISOString(),
        },
      },
    }));
    clearStartStep(repo, sessionId);
    this.deps.log?.(`session ${sessionId}: ${wait.reason}`);
  }

  /**
   * Start a session: in a project whose sessions run in containers, it gets its own first
   * (`docs/remote-runners.md` §8). A start that fails after that removes the container again
   * and forgets it, so the next message starts over in a new one rather than anywhere else.
   */
  private async start(sessionId: string, opts: LaunchOptions): Promise<void> {
    this.keepWorkspaceStart(sessionId, opts);
    const session = this.deps.repo.get(sessionId);
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const sandboxes = this.deps.sandboxes;
    if (!sandboxes?.wants(session, project, { fork: opts.fork !== undefined })) {
      return this.startOn(session, project, opts);
    }
    // Creating a role conversation is a read path. Provision on its first message.
    if (!opts.input && session.role !== "agent") {
      this.deps.repo.update(sessionId, (s) => ({
        ...s,
        status: "idle",
        workspace: { ...s.workspace, backend: sandboxes.target(project), dormant: true },
      }));
      return;
    }
    const home = this.deps.runner.providers().find((p) => p.id === session.provider);
    const runnerId = await sandboxes.place(session, project, home);
    this.deps.repo.update(sessionId, (s) => ({ ...s, runnerId }));
    const backend = runnerForSession(this.deps, sessionId).remote?.().backend;
    this.deps.repo.workspaceUpdate([sessionId], (s) => ({
      ...s,
      workspace: { ...s.workspace, backend, paused: false, dormant: false },
    }));
    try {
      await this.startOn(this.deps.repo.get(sessionId), project, opts);
    } catch (error) {
      if (error instanceof ServiceError && error.code === "runner_login") throw error;
      // A lost acknowledgement after preparation may hide a running turn. Never tear down that disk.
      if (
        !this.deps.repo.find(sessionId)?.startMeta?.workspaceStart ||
        sandboxes.recordFor?.(this.deps.repo.get(sessionId))?.pool
      )
        throw error;
      const released = await sandboxes
        .release(this.deps.repo.get(sessionId), { force: true })
        .catch(() => null);
      if (released?.status !== "removed") throw error;
      this.deps.repo.update(sessionId, (s) => ({ ...s, runnerId: null, workspace: undefined }));
      throw error;
    }
  }

  /**
   * Prepare the session's workspace on its runner, record it on the session, then open the
   * provider session. Throws on failure; nothing reaches the provider when the workspace could
   * not be prepared.
   */
  private async startOn(session: Session, project: Project | null, opts: LaunchOptions) {
    const { repo } = this.deps;
    const sessionId = session.id;
    const runner = runnerForSession(this.deps, sessionId);
    await this.requireRunner(runner);
    // A turn takes its shared slot before a start slot: a turn waiting for capacity must not
    // hold the machine's start slot (issue #4).
    const brief = this.pendingBrief(sessionId);
    const turn = opts.input || brief ? await this.turns.admit(session) : null;
    if (turn && !turn.granted) {
      this.waitForTurn(sessionId, opts, turn.wait);
      return;
    }
    const releaseTurn = turn?.granted ? turn.release : undefined;
    const release = await this.takeStartSlot(runner, sessionId);
    let opened = false;
    try {
      setStartStep(repo, sessionId, "workspace");
      const runnerEnv = await this.credentials(runner, session);
      if (session.workspace?.loginSince)
        repo.workspaceUpdate([session.id], (s) => ({
          ...s,
          workspace: { ...s.workspace, loginSince: undefined },
        }));
      const ws = await this.prepareWorkspace(runner, session, project, opts.workspace, opts.fork);
      if (ws.worktreePath) this.deps.allocated?.(ws.worktreePath);
      const owner =
        opts.workspace.mode === "existing" && !clonesWorkspaces(runner)
          ? repo.inFolder(ws.cwd).find((s) => s.worktreePath && !s.worktreeRemovedAt)
          : undefined;
      if (
        owner &&
        (repo.moving(owner.id) ||
          owner.workspace?.releasing ||
          ["running", "waiting", "starting"].includes(owner.status))
      )
        throw new ServiceError(409, "workspace_busy", "The checkout is being released");
      repo.update(sessionId, (s) => ({
        ...s,
        cwd: ws.cwd,
        worktreePath: ws.worktreePath,
        workspace: ws.worktreePath
          ? {
              ...s.workspace,
              backend: "local",
              generated:
                !!ws.newBranch &&
                (!opts.workspace.branch || opts.workspace.branch.startsWith("codeden/review-")) &&
                !!ws.branch?.startsWith("codeden/"),
            }
          : owner
            ? { ...s.workspace, owner: owner.id, backend: "local" }
            : s.workspace,
        branch: ws.branch,
        baseBranch: ws.baseBranch,
      }));
      // Prepared: later starts open the session where it now is.
      repo.setStartMeta(sessionId, (m) => ({
        ...defaultMeta(opts.workspace),
        ...m,
        workspaceStart: null,
        ...(ws.fallback ? { workspaceFallback: ws.fallback } : {}),
      }));
      const input = brief ? withHandoffBrief(brief, opts.input) : opts.input;
      setStartStep(repo, sessionId, "opening");
      const result = await this.open(
        runner,
        {
          ...session,
          cwd: ws.cwd,
          worktreePath: ws.worktreePath,
          branch: ws.branch,
          baseBranch: ws.baseBranch,
        },
        withSetupNote(input, ws.setupNote),
        runnerEnv,
      );
      opened = true;
      if (brief) this.briefDelivered(sessionId);
      repo.update(sessionId, (s) => ({
        ...s,
        resumeToken: s.resumeToken ?? result.resumeToken,
        runnerId: runner.runnerId() ?? s.runnerId,
        status: s.status === "starting" ? (input ? "running" : "idle") : s.status,
      }));
    } finally {
      release();
      // The turn never started: its shared slot goes back (one that did is released when it ends).
      if (!opened) releaseTurn?.();
      clearStartStep(repo, sessionId);
    }
  }

  /**
   * Take one of the runner's start slots (#5), showing "waiting for a start slot" while
   * others are open. The release is idempotent.
   */
  private async takeStartSlot(runner: RunnerPort, sessionId: string): Promise<() => void> {
    return this.slots.acquire(slotKey(runner), (ahead) =>
      setStartStep(
        this.deps.repo,
        sessionId,
        "waiting",
        ahead > 0 ? `${ahead} start${ahead === 1 ? "" : "s"} ahead` : undefined,
      ),
    );
  }

  /**
   * Re-open a session the runner no longer hosts (runner restart, stopped session) through the
   * provider's resume token, optionally starting a turn. Throws on failure. A session whose
   * workspace was never prepared (its first start failed) gets it prepared now, as at its first
   * start: a fork its worktree, any other session the workspace it asked for. It never runs in
   * the project folder in its place. A handoff whose brief no start delivered yet (§9) sends it
   * now, ahead of `input`.
   */
  async resume(session: Session, input?: UserInput): Promise<void> {
    const unprepared = this.pendingForkStart(session) ?? this.pendingWorkspaceStart(session);
    if (unprepared) {
      await this.start(session.id, { ...unprepared, ...(input ? { input } : {}) });
      return;
    }
    // A container session whose start failed has none: it gets one now, never runs elsewhere.
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    if (session.worktreeRemovedAt && session.workspace?.backup) {
      session = (await this.restoreWorktree(session)).session;
    }
    if (this.deps.sandboxes?.wants(session, project)) {
      await this.start(session.id, {
        workspace: { mode: "worktree" },
        ...(input ? { input } : {}),
      });
      return;
    }
    const runner = runnerForSession(this.deps, session.id);
    await this.requireRunner(runner);
    // A resumed turn takes its shared slot before a start slot (issue #4).
    const brief = this.pendingBrief(session.id);
    const turn = input || brief ? await this.turns.admit(session) : null;
    if (turn && !turn.granted) throw new TurnLimitError(turn.wait);
    const releaseTurn = turn?.granted ? turn.release : undefined;
    const release = await this.takeStartSlot(runner, session.id);
    let opened = false;
    try {
      setStartStep(this.deps.repo, session.id, "workspace");
      const { session: current, setupNote } = await this.restoreWorktree(session);
      const first = brief ? withHandoffBrief(brief, input) : input;
      setStartStep(this.deps.repo, session.id, "opening");
      const result = await this.open(runner, current, withSetupNote(first, setupNote));
      opened = true;
      if (brief) this.briefDelivered(session.id);
      this.deps.repo.update(session.id, (s) => ({
        ...s,
        resumeToken: result.resumeToken ?? s.resumeToken,
        runnerId: runner.runnerId() ?? s.runnerId,
      }));
    } finally {
      release();
      if (!opened) releaseTurn?.();
      clearStartStep(this.deps.repo, session.id);
    }
  }

  /**
   * Recreate a worktree that cleanup removed (§9), at the same path from the session's branch,
   * running the project's setup again. A no-op for sessions that still have their worktree.
   */
  async restoreWorktree(session: Session): Promise<{ session: Session; setupNote: string | null }> {
    if (!session.worktreeRemovedAt) return { session, setupNote: null };
    const { repo } = this.deps;
    if (session.workspace?.backup) {
      const { sandboxes, projects, runner } = this.deps;
      const project = session.projectId ? projects.get(session.projectId) : null;
      if (!sandboxes || !project || sandboxes.target(project) !== "upstash-box")
        throw new ServiceError(409, "runner_required", "Restore this workspace on Upstash Box.");
      return repo.exclusive([session.id], async () => {
        const s = repo.get(session.id);
        if (!s.worktreeRemovedAt || s.runnerId || !s.workspace?.backup || s.workspace.releasing)
          throw new ServiceError(409, "workspace_busy", "Box workspace state changed.");
        const provider = runner.providers().find((p) => p.id === s.provider);
        const runnerId = await sandboxes.place(s, project, provider);
        const restored = repo.update(s.id, (current) => ({
          ...current,
          runnerId,
          resumeToken: null,
          worktreeRemovedAt: null,
          workspace: { ...current.workspace, paused: false, releasing: false },
        }));
        return { session: restored, setupNote: null };
      });
    }
    const owner = repo.get(session.workspace?.owner ?? session.id);
    if (!owner.worktreePath || !owner.worktreeRemovedAt)
      throw new Error("The shared checkout cannot be restored safely");
    const ids = repo
      .inFolder(owner.worktreePath)
      .filter((s) => s.id === owner.id || s.workspace?.owner === owner.id)
      .map((s) => s.id);
    return repo.exclusive(ids, async () => {
      const result = await this.restoreOwner(owner);
      return { session: repo.get(session.id), setupNote: result.setupNote };
    });
  }
  private async restoreOwner(session: Session) {
    if (!session.worktreeRemovedAt || !session.worktreePath || !session.projectId) {
      return { session, setupNote: null };
    }
    await this.deps.beforeAllocate?.();
    const project = this.deps.projects.get(session.projectId);
    const runner = runnerForSession(this.deps, session.id);
    const result = await runner.request(
      {
        name: "workspace.prepare",
        sessionId: session.id,
        repoPath: project.path,
        strategy: "worktree",
        path: session.worktreePath,
        recovery: session.workspace?.recovery,
        requireExistingBranch: !session.workspace?.recovery,
        branch: session.branch ?? undefined,
        baseRef: session.baseBranch ?? project.defaultBranch ?? undefined,
        setupCommands: [],
        seenSetups: seenSetups(project),
      },
      PREPARE_TIMEOUT_MS,
    );
    this.deps.log?.(`session ${session.id}: recreated worktree ${result.cwd}`);
    const ids = this.deps.repo
      .inFolder(session.worktreePath)
      .filter((s) => s.id === session.id || s.workspace?.owner === session.id)
      .map((s) => s.id);
    this.deps.repo.workspaceUpdate(ids, (s) => ({
      ...s,
      cwd: result.cwd,
      worktreePath: s.id === session.id ? result.cwd : null,
      branch: result.branch ?? s.branch,
      worktreeRemovedAt: null,
      updatedAt: new Date().toISOString(),
      workspace: { ...s.workspace, releasing: false, retired: false },
    }));
    this.deps.allocated?.(result.cwd);
    const updated = this.deps.repo.get(session.id);
    return {
      session: updated,
      setupNote: await settleSetup(this.gate(runner), updated, project, result),
    };
  }

  /** What settles setup the runner held (`setup-gate.ts`). */
  private gate(runner: RunnerPort) {
    return { inbox: this.deps.inbox, runner, timeoutMs: PREPARE_TIMEOUT_MS };
  }

  /**
   * Mark a session failed with an inbox item explaining why. A provider that refused to open it
   * (`open_failed`) was reported by the runner first, as the process crash that raised the item
   * (or updated the session's open one), so no second item is raised for the same failure.
   */
  fail(sessionId: string, key: string, error: unknown): void {
    const message = errorMessage(error);
    this.deps.log?.(`session ${sessionId}: ${message}`);
    const found = this.deps.repo.find(sessionId);
    if (!found) return;
    const session = this.deps.repo.update(sessionId, (s) =>
      s.status === "stopped" ? s : { ...s, status: "failed" },
    );
    // A failed session's approvals can no longer be answered (#29); its deferred ask_user
    // questions stay, since an answer arrives as a message.
    this.deps.repo.cancelOpenRequests(sessionId, false);
    if (runnerErrorCode(error) === "open_failed") return;
    this.deps.inbox.raiseRunFailed(session, key, message);
  }

  private async credentials(runner: RunnerPort, session: Session) {
    if (!clonesWorkspaces(runner)) return undefined;
    const remote = runner.providers().find((p) => p.id === session.provider)?.capabilities;
    if (remote?.credentialFree) return undefined;
    // A remote hello cannot expand the server's allowlist for a provider.
    const capabilities = this.deps.runner
      .providers()
      .find((p) => p.id === session.provider)?.capabilities;
    const identity =
      this.deps.sandboxes?.recordFor?.(session)?.pool?.identity ?? session.boxIdentity;
    const env =
      (identity === "subscription" ? undefined : remoteEnv(session.provider, capabilities)) ??
      (identity !== "delegated" && capabilities
        ? await this.deps.sandboxes?.deviceCredentials?.(session, capabilities)
        : undefined);
    if (!env)
      throw new ServiceError(
        400,
        "sandbox_credentials_unavailable",
        "This runner needs a supported delegated credential or an enabled device sign-in.",
      );
    return env;
  }

  /**
   * Open the provider session on the runner (`session.start`) with a freshly minted MCP token,
   * then retire the tokens no running process holds (§8.3). Started: the session's other
   * tokens (their processes are gone). Refused because the session already runs or is being
   * opened (`session_exists`, a second resume racing the first after a restart): only the new
   * token, since that process holds an earlier one. Could not be opened: all of them, nothing
   * runs. Any other failure (a timeout, a lost connection, an error once the process ran)
   * retires nothing: a process may hold the new token or an earlier one; the next open or the
   * session's end retires them.
   *
   * A start the runner answered too late, though a turn of the session already started meanwhile
   * (its events came first), did open it: it counts as opened, with the resume token its events
   * carry, rather than failing a session that is working.
   */
  private async open(
    runner: RunnerPort,
    session: Session,
    input: UserInput | undefined,
    supplied?: Record<string, string>,
  ) {
    const env = supplied ?? (await this.credentials(runner, session));
    const token = runner.mcpProxyUrl()
      ? this.deps.tokens.mint({
          role: session.role,
          sessionId: session.id,
          projectId: session.projectId,
        })
      : null;
    this.markVendorHistory(runner, session);
    session = this.repairModel(runner, session);
    const turnsBefore = this.deps.repo.turnCount(session.id);
    try {
      const result = await runner.request(
        {
          name: "session.start",
          sessionId: session.id,
          providerId: session.provider,
          options: {
            ...this.sessionOptions(session, token),
            ...(env ? { env } : {}),
          },
          input,
        },
        START_TIMEOUT_MS,
      );
      if (token) this.deps.tokens.revokeSession(session.id, token);
      setUnanswered(this.deps.repo, session.id, null);
      return result;
    } catch (error) {
      const code = runnerErrorCode(error);
      if (token && code === "session_exists") this.deps.tokens.revoke(token);
      if (token && NOTHING_RUNS.has(code ?? "")) this.deps.tokens.revokeSession(session.id);
      if (unansweredCode(error) && this.deps.repo.turnCount(session.id) > turnsBefore) {
        this.deps.log?.(`session ${session.id}: ${errorMessage(error)}, but its turn started`);
        setUnanswered(this.deps.repo, session.id, null);
        return { resumeToken: null };
      }
      throw error;
    }
  }

  /**
   * A stored model the provider no longer lists under that name (an alias renamed, a model
   * moved) is matched to what it lists now, and the session keeps the repaired id. A name that
   * matches nothing stays: the provider may still take a model it doesn't list.
   */
  private repairModel(runner: RunnerPort, session: Session): Session {
    if (!session.model) return session;
    const provider = runner.providers().find((p) => p.id === session.provider);
    if (!provider || provider.models.length === 0 || findModel(provider, session.model))
      return session;
    const resolved = resolveModel([provider], { provider: session.provider, model: session.model });
    if (!resolved.ok) return session;
    this.deps.log?.(`session ${session.id}: model "${session.model}" is now "${resolved.model}"`);
    return this.deps.repo.update(session.id, (s) => ({ ...s, model: resolved.model }));
  }

  /**
   * Mark a session whose provider hides its conversations from its own apps as it goes
   * (`StoredStartMeta.vendorHistory`): from now on the runner-start sweep covers it.
   */
  private markVendorHistory(runner: RunnerPort, session: Session): void {
    const provider = runner.providers().find((p) => p.id === session.provider);
    if (!provider?.capabilities.vendorHistory) return;
    const meta = this.deps.repo.find(session.id)?.startMeta;
    if (!meta || meta.vendorHistory) return;
    this.deps.repo.setStartMeta(session.id, (m) => ({ ...(m ?? meta), vendorHistory: true }));
  }

  /**
   * Provider options for a start or resume: model, effort, autonomy, plan mode, cwd, the
   * CodeDen system prompt, and, given the session's MCP token, CodeDen's MCP server through the
   * runner's local proxy. A session still planning reopens in plan mode; one whose plan was
   * approved reopens at its permission level. A project that turned off `CI=true` for its
   * agents (`agentCiEnv`) sends `ciEnv: false`.
   */
  sessionOptions(session: Session, mcpToken: string | null = null): SessionOptions {
    const project = this.projectOf(session);
    const runner = runnerForSession(this.deps, session.id);
    const proxyUrl = runner.mcpProxyUrl();
    const mcpServers: McpServerConfig[] = [];
    if (proxyUrl && mcpToken) {
      mcpServers.push({
        transport: "http",
        name: MCP_SERVER_NAME,
        url: proxyUrl,
        headers: { Authorization: `Bearer ${mcpToken}` },
        toolTimeoutSec: 600,
        trusted: true,
      });
    }
    return SessionOptions.parse({
      sessionId: session.id,
      role: session.role,
      cwd: session.cwd,
      // The project's own folder, for config its worktree lacks (#643); a sandbox's runner works
      // in its own clone and can't see it.
      ...(project && !clonesWorkspaces(runner) ? { projectDir: project.path } : {}),
      model: session.model ?? undefined,
      effort: session.effort ?? undefined,
      speed: session.speed ?? undefined,
      autonomy: session.autonomy,
      planMode: session.planMode ?? false,
      resumeToken: session.resumeToken ?? undefined,
      systemPrompt: this.systemPrompt(session, project),
      // The orchestrator and PMs never write project code (§11.2). Agent sessions at the
      // `read_only` level carry it in `autonomy`, so it can change live.
      readOnly: session.role !== "agent",
      ...(clonesWorkspaces(runner)
        ? {}
        : {
            codedenHome: this.deps.home,
            artifactsDir: this.deps.artifacts?.sessionDir(session.id),
          }),
      mcpServers,
      ...(ownBranch(session) ? { ownBranch: ownBranch(session) } : {}),
      ...(project?.agentCiEnv === false ? { ciEnv: false } : {}),
    });
  }

  /**
   * The CodeDen system prompt, plus the token saver note at the session's level (#602). The note
   * goes only to providers with `capabilities.systemPrompt`, where it holds on resume and after
   * compaction; the others get CodeDen's prompt unchanged.
   */
  private systemPrompt(session: Session, project: Project | null): string {
    const base = codedenSystemPrompt(session, project);
    const settings = this.deps.tokenSaver?.();
    if (!settings) return base;
    const provider = runnerForSession(this.deps, session.id)
      .providers()
      .find((p) => p.id === session.provider);
    if (!provider?.capabilities.systemPrompt) return base;
    const note = tokenSaverNote(tokenSaverLevel(settings, session.role, session.projectId));
    return note ? `${base}\n\n${note}` : base;
  }

  /** A fork's workspace plan while its worktree doesn't exist yet (`ForkStart`). */
  private pendingForkStart(session: Session): ForkStart | null {
    if (session.worktreePath) return null;
    return this.deps.repo.find(session.id)?.startMeta?.forkStart ?? null;
  }

  /** The workspace a start asked for while it isn't prepared yet (`workspaceStart`). */
  private pendingWorkspaceStart(session: Session): { workspace: WorkspaceRequest } | null {
    const workspace = this.deps.repo.find(session.id)?.startMeta?.workspaceStart;
    return workspace ? { workspace } : null;
  }

  /**
   * Keep the workspace this start asks for until it is prepared (`workspaceStart`), before
   * anything can fail. A fork keeps its own plan (`forkStart`).
   */
  private keepWorkspaceStart(sessionId: string, opts: LaunchOptions): void {
    if (opts.fork) return;
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...defaultMeta(opts.workspace),
      ...m,
      workspaceStart: opts.workspace,
    }));
  }

  /**
   * A handoff's brief that no start has delivered yet (§9). A session that has had a turn got
   * it already (a start that timed out after the runner took it), so it is dropped then.
   */
  private pendingBrief(sessionId: string): UserInput | null {
    const brief = this.deps.repo.find(sessionId)?.startMeta?.handoffBrief ?? null;
    if (brief && this.deps.repo.turnCount(sessionId) > 0) {
      this.briefDelivered(sessionId);
      return null;
    }
    return brief;
  }

  /** The brief reached the provider: later starts are plain resumes. */
  private briefDelivered(sessionId: string): void {
    this.deps.repo.setStartMeta(sessionId, (m) => ({
      ...(m ?? defaultMeta({ mode: "worktree" })),
      handoffBrief: null,
    }));
  }

  /** The session's project for its system prompt; null without one (or once it is gone). */
  private projectOf(session: Session): Project | null {
    if (!session.projectId) return null;
    try {
      return this.deps.projects.get(session.projectId);
    } catch {
      return null;
    }
  }

  private async requireRunner(runner: RunnerPort): Promise<void> {
    const ok = await runner.waitForConnection(this.deps.connectTimeoutMs ?? 15_000);
    if (!ok) throw runnerUnavailable(runner);
  }

  private async prepareWorkspace(
    runner: RunnerPort,
    session: Session,
    project: Project | null,
    req: WorkspaceRequest,
    fork?: LaunchFork,
  ): Promise<PreparedWorkspace> {
    if (!project) {
      if (clonesWorkspaces(runner))
        return plain((await runner.request({ name: "workspace.role" })).cwd);
      mkdirSync(this.deps.orchestratorDir, { recursive: true });
      return plain(this.deps.orchestratorDir);
    }
    // A sandbox's runner works in its own clone, at a path it chooses (§9.1).
    if (clonesWorkspaces(runner)) {
      return prepareCloneWorkspace(this.deps.git, runner, session, project, req, {
        fork: fork !== undefined,
        gate: this.gate(runner),
      });
    }
    if (req.mode === "worktree") await this.deps.beforeAllocate?.();
    if (req.mode === "repo_root") return plain(project.path);
    if (req.mode === "existing") {
      if (
        req.path &&
        this.deps.repo
          .inFolder(req.path)
          .some((s) => this.deps.repo.moving(s.id) || s.workspace?.releasing)
      )
        throw new ServiceError(409, "workspace_busy", "Workspace is changing");
      if (!req.path || !existsSync(req.path)) {
        throw new ServiceError(400, "workspace_missing", `Folder not found: ${req.path ?? ""}`);
      }
    }
    const path =
      req.mode === "existing"
        ? (req.path as string)
        : join(this.deps.worktreesDir, project.slug, session.id.slice(0, 8));
    const branch =
      req.branch ??
      (req.mode === "worktree"
        ? `codeden/${slugWords(session.title ?? session.purpose, 5, 40)}-${session.id.slice(0, 4)}`
        : undefined);
    const baseRef = req.baseRef ?? project.defaultBranch ?? undefined;
    // A new worktree of a GitHub project starts from the freshly fetched default branch when the
    // local one is merely behind (§9); the pull request still targets the default branch.
    const fetch =
      req.fetch ?? (project.kind === "github" && req.mode === "worktree" && !req.baseRef);
    try {
      const result = await runner.request(
        {
          name: "workspace.prepare",
          sessionId: session.id,
          repoPath: project.path,
          strategy: req.mode,
          path,
          branch,
          baseRef,
          setupCommands: req.setupCommands ?? [],
          seenSetups: seenSetups(project),
          ...(fetch ? { fetch: true } : {}),
          ...(fork?.restoreCheckpoint ? { restoreCheckpoint: fork.restoreCheckpoint } : {}),
        },
        PREPARE_TIMEOUT_MS,
      );
      return {
        cwd: result.cwd,
        worktreePath: req.mode === "worktree" ? result.cwd : null,
        newBranch: result.newBranch,
        branch: result.branch,
        baseBranch: fork ? fork.baseBranch : (baseRef ?? null),
        fallback: null,
        setupNote: await settleSetup(this.gate(runner), session, project, result),
      };
    } catch (error) {
      // A fork needs its own worktree (the source's code); it never falls back to the root.
      if (fork || runnerErrorCode(error) !== "not_implemented") throw error;
      if (req.mode === "existing") return plain(path);
      return {
        ...plain(project.path),
        fallback: "This runner cannot create worktrees yet; the session runs in the repo root.",
      };
    }
  }
}

/** Start slots are per machine: the runner that will host the agent. */
function slotKey(runner: RunnerPort): string {
  return runner.runnerId() ?? "home";
}

function plain(cwd: string): PreparedWorkspace {
  return {
    cwd,
    worktreePath: null,
    branch: null,
    baseBranch: null,
    fallback: null,
    setupNote: null,
  };
}

function defaultMeta(workspace: WorkspaceRequest) {
  return { workspaceMode: workspace.mode, workspaceFallback: null, forced: null, queuedBehind: [] };
}
