import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  AutonomyLevel,
  CompactSessionResponse,
  ForkSessionRequest,
  ForkSessionResponse,
  HandoffSessionRequest,
  HandoffSessionResponse,
  JsonValue,
  ProviderInfo,
  QueuedMessage,
  QueueSender,
  RespondRequest,
  ReviewSessionRequest,
  ReviewSessionResponse,
  RoleDefaults,
  SendMessageRequest,
  SendMessageResponse,
  Session,
  SessionDetail,
  StartSessionRequest,
  StartSessionResponse,
  UpdateSessionRequest,
  UserInput,
  WorkspaceRequest,
} from "@codeden/contracts";
import { isActiveSession, type Project, projectBlocksTraining } from "@codeden/contracts";
import type { SandboxService } from "../../execution/sandboxes";
import type { McpTokenStore } from "../../mcp/tokens";
import type { SettingsStore } from "../../settings-store";
import type { ArtifactService } from "../artifacts";
import { badRequest, conflict, RunnerLoginRequired, ServiceError } from "../errors";
import type { InboxService } from "../inbox-service";
import { projectDefaultProvider } from "../projects/project-config";
import type { ProjectService } from "../projects/project-service";
import type { ProjectRedetector } from "../projects/redetector";
import {
  assertModelAllowed,
  modelAllowed,
  modelDisplayName,
  modelTrainingOf,
} from "../providers/model-data-policy";
import { supportedSpeed } from "../providers/model-speed";
import {
  type RunnerDeps,
  type RunnerPort,
  runnerErrorCode,
  runnerForSession,
  toServiceError,
} from "../runner-port";
import type { UtilityService } from "../utility";
import { assertProjectActive, inArchivedProject } from "./archived-project";
import { archivedRoleRefusal, isArchivedRoleSession } from "./archived-role";
import { freezeChecks, roundAfter, withRound } from "./checks";
import { compactingRefusal, compactionRunning, compactRefusal, startCompaction } from "./compact";
import { derivePurpose, deriveWorkKey, findConflicts } from "./conflicts";
import { planFork } from "./fork";
import { planHandoff } from "./handoff";
import { type InputDecorator, mayHaveStarted } from "./input-decorator";
import type { LaunchFork, SessionLauncher } from "./launcher";
import type { Outbox } from "./outbox";
import { isTransientRunnerError, isTurnRunningError, OutboxHolds } from "./outbox-holds";
import { planModeUnsupported, readOnlyUnsupported } from "./permissions";
import { AUTO_ORDER, autoOrder } from "./provider-order";
import type { Answerer, QuestionBroker } from "./questions";
import { applyPendingConfig, updateSession } from "./reconfigure";
import type { SessionRepo, StoredStartMeta } from "./repo";
import { planReview } from "./review";
import { sweepStalledStarts as sweepStarts } from "./start-progress";
import { startWorkspace } from "./start-workspace";
import {
  type TurnAdmission,
  TurnLimitError,
  type TurnSlots,
  type TurnWait,
  unlimitedTurnSlots,
} from "./turn-slots";

export interface SessionServiceDeps extends RunnerDeps {
  repo: SessionRepo;
  projects: ProjectService;
  inbox: InboxService;
  artifacts: ArtifactService;
  settings: SettingsStore;
  launcher: SessionLauncher;
  outbox: Outbox;
  questions: QuestionBroker;
  /** Revokes a stopped session's MCP tokens. */
  tokens: Pick<McpTokenStore, "revokeSession">;
  /** Writes the summary in a handoff's brief (§7.4); without it the brief quotes the last reply. */
  utility?: Pick<UtilityService, "handoffSummary">;
  /** Wait before retrying a queued message the runner could not take (default 30 s). */
  outboxRetryMs?: number;
  /** Refuses starts a project's sandboxes can't host (`docs/remote-runners.md` §8). */
  sandboxes?: Pick<SandboxService, "assertStartable" | "wants"> &
    Partial<Pick<SandboxService, "assertPlacement" | "power" | "recordFor" | "identityFor">>;
  /**
   * Brings a project's record up to date with its folder (`isGitRepo`) when the start-up check
   * hasn't reached it yet (#425). Without it, starts trust the record as it is.
   */
  projectChecks?: Pick<ProjectRedetector, "current">;
  /**
   * The turns running at once across every project (issue #4). Without it, turns are not
   * limited by the shared pool.
   */
  turnSlots?: TurnSlots;
}

/** What the session service needs from the checks loop (`ChecksLoop`). */
export interface CheckRuns {
  /** End the session's check run; true when one was running. */
  cancel(sessionId: string, outcome: "stopped" | "superseded"): Promise<boolean>;
  /** Whether checks are running for the session now. */
  isRunning(sessionId: string): boolean;
}

const BUSY = new Set(["running", "waiting"]);
const NOT_STARTED = new Set(["created", "queued", "starting"]);
/** Statuses in which the next queued message is delivered. */
const FLUSHABLE = new Set(["idle", "interrupted", "failed"]);
/** Final outcomes a stop never rewrites: the session's status keeps saying what happened. */
const FINISHED = new Set(["completed", "failed", "stopped"]);

/**
 * Agent sessions: start (with the §8.4 conflict check), messages, steering, interrupts,
 * approvals and stop. Starts return immediately; the runner work happens in the background
 * and shows up through the event stream.
 */
export class SessionService {
  /** Background launches, so tests and shutdown can await them. */
  readonly launching = new Map<string, Promise<void>>();
  /** Rewrites a turn's input at send time (the orchestration status digest, §8.4). */
  private inputDecorator: InputDecorator | undefined;
  private checkRuns: CheckRuns | undefined;
  private readonly holds: OutboxHolds;
  /**
   * Sessions with a turn on its way to the runner (between the status check and the runner's
   * answer). Another message for one of them waits in the queue instead of racing it into a
   * second turn.
   */
  private readonly delivering = new Set<string>();
  /**
   * Sessions being stopped with their queue kept (`stopKeepingQueue`). A message for one of them
   * waits in the queue, which moves on with the rest, instead of starting a turn on it.
   */
  private readonly retiring = new Set<string>();
  private readonly turns: TurnSlots;
  /** Sessions whose queue waits for a shared turn: retried when one frees (issue #4). */
  private readonly turnWaiters = new Set<string>();

  constructor(private readonly deps: SessionServiceDeps) {
    this.holds = new OutboxHolds({
      retryMs: deps.outboxRetryMs,
      onRetry: (id) => void this.flushOutbox(id).catch(() => undefined),
    });
    this.turns = deps.turnSlots ?? unlimitedTurnSlots();
  }

  setInputDecorator(fn: InputDecorator): void {
    this.inputDecorator = fn;
  }

  /** The checks loop (§9 Project checks): Stop and new messages end a check run. */
  setCheckRuns(runs: CheckRuns): void {
    this.checkRuns = runs;
  }

  /**
   * Model and effort (applied on the next turn), autonomy and plan mode (pushed to the runner)
   * or title.
   */
  async update(id: string, req: UpdateSessionRequest): Promise<Session> {
    if (req.untilChecksPass !== undefined || req.checkRounds !== undefined) {
      const session = this.deps.repo.get(id);
      if (session.role !== "agent" || !session.checks?.commands.length) {
        throw badRequest(
          "This session has no project checks: add `checks` to .codeden/project.json and start a new session",
          "no_checks",
        );
      }
    }
    if (req.autonomy === "read_only" || req.planMode !== undefined) {
      const session = this.deps.repo.get(id);
      if (req.autonomy === "read_only") {
        this.assertReadOnlySupported(session.role, session.provider, req.autonomy, id);
      }
      if (req.planMode !== undefined) {
        this.assertPlanModeSupported(session.role, session.provider, id);
      }
    }
    if (req.model !== undefined || req.speed !== undefined) {
      const session = this.deps.repo.get(id);
      const model = req.model === undefined ? session.model : req.model;
      if (req.speed) assertSpeed(this.provider(session.provider, id), model, req.speed);
      // Changing models never carries a paid tier over implicitly.
      else if (model !== session.model && session.speed) req = { ...req, speed: null };
      // Switching to a model that may train is refused in a blocking project (#10).
      if (req.model !== undefined) {
        assertModelAllowed(this.projectOf(session), this.provider(session.provider, id), req.model);
      }
    }
    const updated = await updateSession(this.deps.repo, this.runnerOf(id), id, req);
    if (req.model !== undefined) {
      // The label the new model was chosen under (#10), and queued messages may go again.
      this.deps.repo.setStartMeta(id, (m) => ({
        ...(m ?? fallbackMeta()),
        modelTraining: modelTrainingOf(this.provider(updated.provider, id), req.model),
      }));
      this.holds.release(id);
    }
    return updated;
  }

  /** Refuse a fork, handoff or review whose model may train in a blocking project (#10). */
  private assertPlannedAllowed(session: Session, sourceId: string): void {
    assertModelAllowed(
      this.projectOf(session),
      this.provider(session.provider, sourceId),
      session.model,
    );
  }

  /** A session's project, or null when it has none (or it is gone). */
  private projectOf(session: Session): Project | null {
    if (!session.projectId) return null;
    try {
      return this.deps.projects.get(session.projectId);
    } catch {
      return null;
    }
  }

  /**
   * Reject the `read_only` level on a provider that cannot enforce it (§11.2), as loaded by the
   * session's runner (the home runner for a session not made yet).
   */
  private assertReadOnlySupported(
    role: Session["role"],
    providerId: string,
    level: AutonomyLevel,
    sessionId?: string,
  ) {
    const problem = readOnlyUnsupported(role, level, this.provider(providerId, sessionId));
    if (problem) throw badRequest(problem, "read_only_unsupported");
  }

  /** Reject plan mode for role sessions and on providers without `capabilities.planMode`. */
  private assertPlanModeSupported(role: Session["role"], providerId: string, sessionId?: string) {
    const problem = planModeUnsupported(role, this.provider(providerId, sessionId));
    if (problem) throw badRequest(problem, "plan_mode_unsupported");
  }

  detail(id: string): SessionDetail {
    const found = this.deps.repo.find(id);
    if (!found) this.missing(id);
    return {
      session: found.session,
      usage: found.usage,
      followups: this.deps.repo.latestFollowups(found.session),
      startMeta: this.deps.repo.publicStartMeta(found.startMeta),
      queuedMessages: this.deps.outbox.count(id),
    };
  }

  async start(req: StartSessionRequest): Promise<StartSessionResponse> {
    const { repo, projects } = this.deps;
    // The workspace follows `isGitRepo`: read it once the folder has been checked since start.
    if (req.projectId) await this.deps.projectChecks?.current(req.projectId);
    const project = req.projectId ? projects.get(req.projectId) : null;
    if (project?.archivedAt) throw badRequest("The project is archived", "project_archived");
    if (!project && req.role !== "orchestrator") {
      throw badRequest("projectId is required for this role", "project_required");
    }
    // Refused before the conflict check: a worktree that can't be made is never queued either.
    const workspace = startWorkspace(req.workspace, project);
    const purpose = derivePurpose(req.purpose, req.input?.text);
    const workKey = deriveWorkKey({
      workKey: req.workKey,
      issueNumber: req.issue?.number,
      purpose,
    });
    const scope = { projectId: req.projectId, ...req.scope };

    const conflicts = findConflicts({ workKey, scope }, repo.activeWork(req.projectId));
    let queuedBehind: string[] = [];
    let forced: StoredStartMeta["forced"] = null;
    if (conflicts.length > 0) {
      const decision = req.conflict;
      if (!decision) return { status: "conflict", existing: conflicts };
      switch (decision.resolution) {
        case "skip":
          return { status: "skipped" };
        case "join": {
          const target = repo.get(decision.sessionId);
          if (target.projectId !== req.projectId) {
            throw badRequest("Can only join a session in the same project", "join_mismatch");
          }
          if (req.input) {
            await this.send(target.id, { input: req.input, whenBusy: "queue" }, req.startedBy.kind);
          }
          return { status: "joined", sessionId: target.id };
        }
        case "wait":
          queuedBehind = decision.behindId ? [decision.behindId] : conflicts.map((c) => c.id);
          break;
        case "force":
          forced = { reason: decision.reason, conflictsWith: conflicts.map((c) => c.id) };
          break;
      }
    }

    const queued = queuedBehind.length > 0;
    const session = this.buildSession(req, project, { purpose, workKey, scope, queued });
    const meta: StoredStartMeta = {
      workspaceMode: workspace.mode,
      workspaceFallback: null,
      forced,
      queuedBehind,
      // The label the chosen model carried now (#10): a later send is refused if it turns may-train.
      modelTraining: modelTrainingOf(this.provider(session.provider), session.model),
      // A pending start keeps its pasted images and files as artifacts, like a queued message.
      pending: queued
        ? { input: req.input && this.externalize(session, req.input), workspace }
        : null,
      // What a role session is compared with when its role's provider setting changes.
      ...(req.role !== "agent" && {
        roleProvider: this.deps.settings.get().providers[req.role].provider,
      }),
    };
    repo.create(session, meta);
    if (queued) {
      return { status: "queued", sessionId: session.id, behind: queuedBehind };
    }
    this.launchInBackground(session.id, req.input, workspace);
    return { status: "started", sessionId: session.id };
  }

  /**
   * Fork an agent session (§9): a new session with a copy of its conversation, in a new
   * worktree started from its latest checkpoint, or from a named turn's ("Fork from here",
   * `fork.ts`). The worktree is made in the background.
   */
  async fork(id: string, req: ForkSessionRequest): Promise<ForkSessionResponse> {
    const { repo, projects } = this.deps;
    await this.sourceProjectChecked(id);
    const plan = await planFork({ repo, projects, runner: this.runnerOf(id) }, id, req);
    this.assertPlannedAllowed(plan.session, id);
    plan.meta.modelTraining = modelTrainingOf(
      this.provider(plan.session.provider, id),
      plan.session.model,
    );
    repo.create(plan.session, plan.meta);
    this.launchInBackground(plan.session.id, undefined, plan.start.workspace, plan.start.fork);
    return { sessionId: plan.session.id };
  }

  /**
   * Hand an agent session off (§9): a new session, on any provider, with its code as a fork has
   * it and a brief of its work as the first message, which starts a turn (`handoff.ts`). The
   * worktree is made in the background. The brief is kept with the start metadata, and the
   * launcher sends it with whichever start opens the session, so a failed first start keeps it.
   */
  async handoff(id: string, req: HandoffSessionRequest): Promise<HandoffSessionResponse> {
    const { repo, projects, utility } = this.deps;
    await this.sourceProjectChecked(id);
    const plan = await planHandoff({ repo, projects, runner: this.runnerOf(id), utility }, id, req);
    this.assertPlannedAllowed(plan.session, id);
    plan.meta.modelTraining = modelTrainingOf(
      this.provider(plan.session.provider, id),
      plan.session.model,
    );
    repo.create(plan.session, plan.meta);
    this.launchInBackground(plan.session.id, undefined, plan.start.workspace, plan.start.fork);
    return { sessionId: plan.session.id };
  }

  /**
   * Review an agent session's changes (§9): a new read-only session, on any provider that
   * enforces read-only, with its code as a handoff has it and a review brief as the first
   * message, which starts a turn (`review.ts`). The worktree is made in the background, and the
   * launcher delivers the brief as it does a handoff's.
   */
  async review(id: string, req: ReviewSessionRequest): Promise<ReviewSessionResponse> {
    const { repo, projects } = this.deps;
    await this.sourceProjectChecked(id);
    const plan = await planReview({ repo, projects, runner: this.runnerOf(id) }, id, req);
    this.assertPlannedAllowed(plan.session, id);
    plan.meta.modelTraining = modelTrainingOf(
      this.provider(plan.session.provider, id),
      plan.session.model,
    );
    repo.create(plan.session, plan.meta);
    this.launchInBackground(plan.session.id, undefined, plan.start.workspace, plan.start.fork);
    return { sessionId: plan.session.id };
  }

  /** Fork, handoff and review refuse a project that isn't a git repository: check it first. */
  private async sourceProjectChecked(sessionId: string): Promise<void> {
    const projectId = this.deps.repo.find(sessionId)?.session.projectId;
    if (projectId) await this.deps.projectChecks?.current(projectId);
  }

  /**
   * A start that made no progress for 10 minutes explains itself, fails, and gets a Retry
   * item (#5); Retry continues the same session, never a second one.
   */
  sweepStalledStarts(): void {
    sweepStarts({ repo: this.deps.repo, inbox: this.deps.inbox });
  }

  /** Start a queued session whose blockers finished (called by the queue). */
  startQueued(session: Session): void {
    const meta = this.deps.repo.find(session.id)?.startMeta;
    const pending = meta?.pending ?? { workspace: { mode: "worktree" as const } };
    this.deps.repo.setStartMeta(session.id, (m) => ({
      ...(m ?? meta ?? fallbackMeta()),
      pending: null,
    }));
    this.deps.repo.update(session.id, (s) =>
      s.status === "queued"
        ? {
            ...s,
            status: "starting",
            workspace: s.workspace?.waiting ? { ...s.workspace, waiting: undefined } : s.workspace,
          }
        : s,
    );
    this.launchInBackground(
      session.id,
      pending.input,
      pending.workspace,
      undefined,
      pending.attempts,
    );
  }

  /** Send now, steer or queue (`whenBusy`); `from` labels the message if it is queued. */
  async send(
    id: string,
    req: SendMessageRequest,
    from: QueueSender = "user",
  ): Promise<SendMessageResponse> {
    const session = this.deps.repo.get(id);
    assertProjectActive(this.deps.projects, session);
    // A newer session holds the role: this one stays archived (§8.1).
    if (isArchivedRoleSession(session)) throw archivedRoleRefusal(session);
    if (NOT_STARTED.has(session.status) || session.workspace?.waiting?.login)
      return this.enqueue(id, req.input, from);
    // A turn on its way to the runner counts as running, though there is nothing to steer yet.
    // So does a session being retired: the message moves on with its queue (`stopKeepingQueue`).
    const delivering = this.delivering.has(id) || this.retiring.has(id);
    if (BUSY.has(session.status) || delivering) {
      if (req.whenBusy === "reject") throw conflict("A turn is running", "turn_running");
      if (req.whenBusy === "steer" && !delivering) {
        try {
          await this.steer(id, req.input);
          return { status: "steered" };
        } catch (error) {
          const code = runnerErrorCode(error);
          // The provider has no turn to steer after all (it just ended, or the provider ended it
          // because it lost the conversation): the message goes as the next turn.
          if (code === "no_turn") {
            const queued = this.enqueue(id, req.input, from);
            this.flushIfSettled(id);
            return queued;
          }
          // A compaction can't be steered: the message goes once it ends.
          if (code !== "compacting") throw error;
        }
      }
      return this.enqueue(id, req.input, from);
    }
    // Its place in the queue, should it end up there: ahead of messages that arrive meanwhile.
    const place = this.deps.outbox.reserve();
    try {
      await this.sendNow(session, req.input, from);
    } catch (error) {
      // A full shared turn limit is not a failure: the message waits in the queue, and the
      // session says why and its place in line (issue #4). A caller that asked to reject on a
      // busy session gets the error instead, so its scheduler retries.
      if (error instanceof TurnLimitError && req.whenBusy !== "reject") {
        this.markTurnWait(id, error.wait);
        return this.enqueue(id, req.input, from, place);
      }
      if (error instanceof RunnerLoginRequired && from === "user") {
        const queued = this.enqueue(id, req.input, from, place);
        this.waitForLogin(id, error);
        return queued;
      }
      // The provider is still running a turn the server had not seen: the message waits for it.
      if (isTurnRunningError(error)) {
        if (req.whenBusy === "reject") throw conflict("A turn is running", "turn_running");
        const queued = this.enqueue(id, req.input, from, place);
        this.flushIfSettled(id);
        return queued;
      }
      // CodeDen's own roles never lose a message to a runner restart: it waits in the queue.
      // The user sees the error instead; a wake (`reject`) is retried by its scheduler.
      if (from === "user" || req.whenBusy === "reject" || !isTransientRunnerError(error)) {
        throw error;
      }
      this.holds.hold(id, true);
      return this.enqueue(id, req.input, from, place);
    }
    this.holds.release(id);
    return { status: "sent" };
  }

  async steer(id: string, raw: UserInput): Promise<void> {
    const session = this.deps.repo.get(id);
    assertProjectActive(this.deps.projects, session);
    if (!BUSY.has(session.status)) throw conflict("No turn is running", "no_turn");
    if (!this.provider(session.provider, id)?.capabilities.steer) {
      throw conflict("This provider cannot steer a running turn", "unsupported");
    }
    if (compactionRunning(this.deps.repo, session)) throw compactingRefusal();
    const input = this.forRunner(session, raw);
    await this.runnerOf(id)
      .request({ name: "session.steer", sessionId: id, input })
      .catch((e) => {
        throw toServiceError(e);
      });
  }

  async interrupt(id: string): Promise<void> {
    this.deps.repo.get(id);
    this.deps.outbox.clear(id);
    // Between turns, Stop ends the session's check run: no turn is running to interrupt.
    if (await this.checkRuns?.cancel(id, "stopped")) return;
    await this.runnerOf(id)
      .request({ name: "session.interrupt", sessionId: id })
      .catch((e) => {
        throw toServiceError(e);
      });
  }

  /**
   * "Compact now" (`./compact`): the provider compacts the conversation as a turn of its own.
   * Refused while a turn runs, checks run or messages wait, on providers without
   * `capabilities.compact`, and for sessions with no conversation yet or archived. Messages sent
   * meanwhile queue behind it.
   */
  async compact(id: string): Promise<CompactSessionResponse> {
    const session = this.deps.repo.get(id);
    assertProjectActive(this.deps.projects, session);
    const refusal = compactRefusal(session, this.provider(session.provider, id), {
      delivering: this.delivering.has(id),
      queued: this.deps.outbox.count(id),
      checking: this.checkRuns?.isRunning(id) ?? false,
    });
    if (refusal) throw refusal;
    this.delivering.add(id);
    try {
      await startCompaction(
        { repo: this.deps.repo, launcher: this.deps.launcher, runnerOf: (s) => this.runnerOf(s) },
        session,
      );
    } finally {
      this.delivering.delete(id);
      // Messages that arrived meanwhile go once the compaction is over (or didn't start).
      if (this.deps.outbox.count(id) > 0) this.flushIfSettled(id);
    }
    return { status: "compacting" };
  }

  /** Answer a question or approval; `by` is who answered a question (the user or the PM). */
  async respond(id: string, req: RespondRequest, by: Answerer = "user"): Promise<void> {
    this.deps.repo.get(id);
    // Questions asked through CodeDen's ask_user tool are answered here, not by the provider.
    if (await this.deps.questions.respond(id, req.requestId, req.response, by)) return;
    await this.runnerOf(id)
      .request({
        name: "session.respond",
        sessionId: id,
        requestId: req.requestId,
        response: req.response,
      })
      .catch((e) => {
        throw toServiceError(e);
      });
    const resolution: JsonValue =
      req.response.kind === "approval"
        ? { decision: req.response.decision, decidedBy: req.response.decidedBy ?? "user" }
        : req.response.kind === "answer"
          ? { answers: req.response.answers, decidedBy: by }
          : { status: "cancelled" };
    this.deps.inbox.closeForRequest(id, req.requestId, resolution);
  }

  /**
   * Stop a session: drop its queued messages, end its provider process, revoke its MCP tokens
   * and expire its open approvals and questions (cancelled, never approved, #29). A session
   * that already finished (completed, failed) keeps its status.
   */
  async stop(id: string): Promise<Session> {
    const session = this.deps.repo.get(id);
    this.deps.outbox.clear(id);
    this.holds.release(id);
    if (session.status !== "queued" && session.status !== "created") {
      try {
        await this.runnerOf(id).request({ name: "session.stop", sessionId: id }, 15_000);
      } catch (error) {
        const code = runnerErrorCode(error);
        if (code !== "unknown_session" && code !== "runner_unavailable")
          throw toServiceError(error);
      }
    }
    // The provider process is gone, so its tokens go too (§8.3), whatever status the session
    // keeps: a failed session isn't revoked by the lifecycle. Resuming mints a new token.
    this.deps.tokens.revokeSession(id);
    // The requests themselves end cancelled, not just their inbox items (#29), so no
    // live-looking approval card survives in the transcript either.
    this.deps.repo.cancelOpenRequests(id, true);
    this.deps.inbox.dismissRequestsForSession(id, "session stopped");
    return this.deps.repo.update(id, (s) =>
      FINISHED.has(s.status) ? s : { ...s, status: "stopped", endedAt: new Date().toISOString() },
    );
  }

  /**
   * Stop a session whose queued messages move on to another session (a role moved to another
   * provider, `RoleSessions`): they are returned instead of dropped. They leave the queue
   * before anything is awaited, so no delivery can send one to the session being stopped, and a
   * message that arrives meanwhile is queued (`retiring`) and returned with them; if the stop
   * fails they go back in their places.
   */
  async stopKeepingQueue(id: string): Promise<QueuedMessage[]> {
    const taken = this.deps.outbox.clear(id);
    this.retiring.add(id);
    try {
      await this.stop(id);
    } catch (error) {
      this.retiring.delete(id);
      this.restoreQueued(taken);
      this.flushIfSettled(id);
      throw error;
    }
    this.retiring.delete(id);
    // Whatever was queued while the runner stopped it.
    return [...taken, ...this.deps.outbox.clear(id)];
  }

  /** Put messages taken with `stopKeepingQueue` back in their session's queue, in their places. */
  restoreQueued(messages: QueuedMessage[]): void {
    for (const message of messages) this.deps.outbox.restore(message);
  }

  /**
   * Open a session a retirement stopped again, and deliver what is queued for it: an abandoned
   * change put its messages back, and nothing else would start it (a Stop or a new message
   * leaves no retry behind). A session whose turn runs again is left alone, and one with
   * nothing queued stays stopped (no turn is started for nothing).
   */
  reopen(id: string): void {
    if (this.deps.outbox.count(id) === 0) return;
    this.deps.repo.update(id, (s) => (s.status === "stopped" ? { ...s, status: "idle" } : s));
    this.flushIfSettled(id);
  }

  /**
   * Queue messages taken from another session (`stopKeepingQueue`) for this one, in their
   * order and each with its sender. They are delivered like any queued message.
   */
  adoptQueued(id: string, messages: Pick<QueuedMessage, "input" | "from">[]): void {
    for (const message of messages) this.deps.outbox.push(id, message.input, message.from);
    if (messages.length > 0) this.flushIfSettled(id);
  }

  /**
   * Send the next queued message once no turn is running (idle, or after a failed or
   * interrupted turn). If delivery fails the message goes back in its place and delivery
   * pauses (`OutboxHolds`); only an error that is not a runner restart fails the session. A
   * turn still running on the runner is no error: the message waits for its end.
   */
  async flushOutbox(id: string): Promise<void> {
    if (this.holds.isHeld(id) || this.delivering.has(id) || this.retiring.has(id)) return;
    const next = this.deps.outbox.peek(id);
    if (!next) return;
    const session = this.deps.repo.get(id);
    if (session.workspace?.waiting?.login) return;
    if (!FLUSHABLE.has(session.status) || isArchivedRoleSession(session)) return;
    // Its project was archived while the message waited: it stays queued, undelivered.
    if (inArchivedProject(this.deps.projects, session)) return;
    this.deps.outbox.remove(next, "sent");
    try {
      await this.sendNow(session, next.input, next.from);
    } catch (error) {
      if (isTurnRunningError(error)) {
        this.deps.outbox.restore(next);
        this.flushIfSettled(id);
        return;
      }
      if (error instanceof RunnerLoginRequired) {
        this.deps.outbox.restore(next);
        this.waitForLogin(id, error);
        return;
      }
      // The model newly may train (#10): the message waits in its place, undelivered, until the
      // model changes or the project allows it. The session itself has not failed.
      if (error instanceof ServiceError && error.code === "model_may_train") {
        this.holds.hold(id, false);
        this.deps.outbox.restore(next);
        return;
      }
      // The shared turn limit is full: the message goes back in its place and waits for a slot
      // (the session says why), never failing the session (issue #4).
      if (error instanceof TurnLimitError) {
        this.deps.outbox.restore(next);
        this.markTurnWait(id, error.wait);
        this.holds.hold(id, true);
        return;
      }
      const transient = isTransientRunnerError(error);
      this.holds.hold(id, transient);
      this.deps.outbox.restore(next);
      if (!transient && session.status !== "failed") {
        this.deps.launcher.fail(id, `send-${Date.now()}`, error);
      }
    }
  }

  private waitForLogin(id: string, error: RunnerLoginRequired) {
    this.deps.repo.update(id, (s) => ({
      ...s,
      status: "idle",
      workspace: {
        ...s.workspace,
        loginSince: new Date().toISOString(),
        waiting: { reason: error.message, login: error.login, retryAt: new Date().toISOString() },
      },
    }));
  }

  /** The session waits for a shared turn: say why and its place in line (issue #4). */
  private markTurnWait(id: string, wait: TurnWait): void {
    this.turnWaiters.add(id);
    this.deps.repo.update(id, (s) => ({
      ...s,
      workspace: {
        ...s.workspace,
        waiting: {
          code: "turn",
          reason: wait.reason,
          position: wait.position,
          retryAt: new Date().toISOString(),
        },
      },
    }));
  }

  /** A turn is starting for the session: it no longer waits for one. */
  private clearTurnWait(id: string): void {
    this.turnWaiters.delete(id);
    const found = this.deps.repo.find(id);
    if (found?.session.workspace?.waiting?.code !== "turn") return;
    this.deps.repo.update(id, (s) => ({
      ...s,
      workspace: { ...s.workspace, waiting: undefined },
    }));
  }

  /**
   * A shared turn ended: retry what waited for one, in line (issue #4). Queued starts go back
   * through the queue drain (`SessionLifecycle`); queued messages are delivered now. The queues
   * are persisted, so a restart retries them too (`SessionRecovery`).
   */
  resumeTurnWaiters(): void {
    for (const id of new Set([...this.turnWaiters, ...this.turns.waitingIds()])) {
      const found = this.deps.repo.find(id);
      // Gone, or read-only (an archived session or project): its turn will never run, so it
      // leaves the line instead of capping a live project at half the limit forever.
      if (
        !found ||
        inArchivedProject(this.deps.projects, found.session) ||
        isArchivedRoleSession(found.session)
      ) {
        this.turnWaiters.delete(id);
        this.turns.forget(id);
        continue;
      }
      if (found.session.workspace?.waiting?.code === "turn") {
        this.deps.repo.update(id, (s) => ({
          ...s,
          workspace: { ...s.workspace, waiting: undefined },
        }));
      }
      if (this.deps.outbox.count(id) > 0) {
        this.holds.release(id);
        void this.flushOutbox(id).catch(() => undefined);
      } else if (found.session.status !== "queued") {
        this.turnWaiters.delete(id);
        this.turns.forget(id);
      }
    }
  }
  /** A runner is ready again: retry the paused deliveries of its sessions (§4.2). */
  releaseOutboxes(which?: (sessionId: string) => boolean): void {
    this.holds.releaseAll(which);
  }

  /** A turn is on its way to the runner for this session (sent, the runner hasn't answered). */
  isDelivering(id: string): boolean {
    return this.delivering.has(id);
  }

  /**
   * Re-open a session whose turn was cut off by a runner restart and tell the agent to carry
   * on (§4.2). Resumes through the provider's resume token. A message already on its way
   * re-opens it (a PM or the factory wrote to it first), so nothing is sent: a second resume
   * would open the conversation twice.
   */
  async continueAfterRestart(id: string, text: string): Promise<void> {
    if (this.delivering.has(id)) return;
    const session = this.deps.repo.get(id);
    if (inArchivedProject(this.deps.projects, session) || isArchivedRoleSession(session)) return;
    try {
      await this.sendNow(session, { text, attachments: [], from: "codeden" }, "codeden");
    } catch (error) {
      // No shared turn now: the continue message waits in the queue instead of failing the
      // recovered session (issue #4).
      if (!(error instanceof TurnLimitError)) throw error;
      this.markTurnWait(id, error.wait);
      this.deps.outbox.push(id, { text, attachments: [] }, "codeden");
    }
  }

  sessionsWithQueuedMessages(): string[] {
    return this.deps.outbox.sessionsWithMessages();
  }

  hasOutbox(id: string): boolean {
    return this.deps.outbox.count(id) > 0;
  }

  /**
   * Drop a session's queued messages from one sender (the factory withdrawing requests that no
   * longer apply). A message already taken out for delivery is gone from the queue and stays sent.
   * Returns how many were dropped.
   */
  dropQueued(id: string, from: QueueSender): number {
    const mine = this.deps.outbox.list(id).filter((m) => m.from === from);
    for (const m of mine) this.deps.outbox.remove(m, "dropped");
    return mine.length;
  }

  // ---------------------------------------------------------------- internals

  /**
   * The session's model now may train in a blocking project, though it did not when the model
   * was chosen (#10). Null when the model is allowed, or was already may-train then.
   */
  private newlyMayTrain(session: Session): { name: string; message: string } | null {
    const project = this.projectOf(session);
    if (!project || !projectBlocksTraining(project)) return null;
    const provider = this.provider(session.provider, session.id);
    if (modelTrainingOf(provider, session.model) !== "may-train") return null;
    const chosen = this.deps.repo.find(session.id)?.startMeta?.modelTraining;
    if (chosen === "may-train") return null;
    const name = modelDisplayName(provider, session.model);
    return {
      name,
      message: `${name} now may train on what it is sent, and ${project.name} blocks models that may train. The message was not sent. Change the session's model, or allow it for this project in Settings → General → “Block models that may train”.`,
    };
  }

  /** One inbox notice per session that its model newly may train (#10). */
  private warnModelMayTrain(session: Session, refusal: { name: string; message: string }): void {
    const now = new Date().toISOString();
    this.deps.inbox.put({
      id: `inbox:model-may-train:${session.id}`,
      kind: "message",
      status: "open",
      priority: "normal",
      notify: "failure",
      title: `${refusal.name} now may train on what it is sent`,
      body: `${refusal.message} Nothing was sent to it.`,
      projectId: session.projectId,
      sessionId: session.id,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      resolution: null,
    });
  }

  /**
   * Start a turn. Marks the session `delivering` before anything is awaited; messages queued
   * meanwhile are delivered once it is settled again (`flushIfSettled`).
   */
  private async sendNow(session: Session, raw: UserInput, from: QueueSender): Promise<void> {
    // Warn before sending to a model that newly may train (#10): refused here, before the runner.
    const newlyTraining = this.newlyMayTrain(session);
    if (newlyTraining) {
      this.warnModelMayTrain(session, newlyTraining);
      throw conflict(newlyTraining.message, "model_may_train");
    }
    if (this.deps.repo.moving(session.id))
      throw conflict("Workspace transition in progress. Retry when it finishes.", "workspace_busy");
    if (session.workspace?.releasing)
      throw conflict("Workspace release in progress", "workspace_busy");
    if (
      (session.worktreePath || session.workspace?.owner) &&
      session.cwd &&
      this.deps.repo
        .inFolder(session.cwd)
        .some(
          (other) =>
            other.id !== session.id && (isActiveSession(other) || this.delivering.has(other.id)),
        )
    )
      throw conflict(
        "Another task is using this checkout. Wait for it to finish or fork it.",
        "workspace_busy",
      );
    // Marked before the admission awaits, as ever: a second delivery for this session (a send
    // racing the queue) must see it in flight and not open the same turn twice.
    this.delivering.add(session.id);
    // The shared turn limit comes after the session's own refusals, before the runner: a full
    // pool keeps the turn queued, never half-started (issue #4).
    let turn: TurnAdmission;
    try {
      turn = await this.turns.admit(session);
    } catch (error) {
      this.delivering.delete(session.id);
      throw error;
    }
    if (!turn.granted) {
      this.delivering.delete(session.id);
      throw new TurnLimitError(turn.wait);
    }
    this.clearTurnWait(session.id);
    let started = false;
    try {
      // A new message takes over from a check run; the loop's own message comes after its run.
      await this.checkRuns?.cancel(session.id, "superseded");
      this.countChecksRound(session.id, raw, from);
      const decorated = this.inputDecorator?.(session, raw, from) ?? { input: raw };
      try {
        await this.deliver(session, this.forRunner(session, decorated.input));
      } catch (error) {
        decorated.failed?.(error);
        throw error;
      }
      started = true;
      decorated.delivered?.();
    } finally {
      // A turn that never reached the runner gives its shared slot back; one that started is
      // released when it ends (`SessionLifecycle`).
      if (!started) turn.release();
      this.delivering.delete(session.id);
      // The turn may have ended before the runner's answer: the flush its end triggered found
      // this delivery in flight and skipped, so nothing else would send what queued up.
      if (this.deps.outbox.count(session.id) > 0) this.flushIfSettled(session.id);
    }
  }

  /** The checks loop's round count follows a message on its way to the session (`roundAfter`). */
  private countChecksRound(id: string, input: UserInput, from: QueueSender): void {
    const round = roundAfter(input, from);
    if (round === undefined) return;
    this.deps.repo.update(id, (s) => {
      const checks = s.checks && withRound(s.checks, round);
      return checks && checks !== s.checks ? { ...s, checks } : s;
    });
  }

  /**
   * Deliver the queue on the next tick if no turn is running: after a delivery (its turn may
   * already be over) or a refusal because a turn was running (that turn may have ended before
   * the refusal was handled). Otherwise the end of the turn delivers it (`SessionLifecycle`).
   * It runs after the caller's error handling, so a delivery pause (`OutboxHolds`) set there
   * still applies.
   */
  private flushIfSettled(id: string): void {
    const status = this.deps.repo.find(id)?.session.status;
    if (!status || !FLUSHABLE.has(status)) return;
    setImmediate(() => void this.flushOutbox(id).catch(() => undefined));
  }

  /** Hand a turn's input to the runner, resuming the session when it no longer hosts it. */
  private async deliver(session: Session, input: UserInput): Promise<void> {
    const sandboxes = this.deps.sandboxes;
    sandboxes?.assertPlacement?.(session);
    if (session.worktreeRemovedAt && session.workspace?.backup)
      session = (await this.deps.launcher.restoreWorktree(session)).session;
    if (
      sandboxes?.power &&
      sandboxes.recordFor?.(session) &&
      (session.workspace?.paused || !this.runnerOf(session.id).isConnected())
    ) {
      await sandboxes.power(session, true);
      this.deps.repo.workspaceUpdate([session.id], (s) => ({
        ...s,
        workspace: { ...s.workspace, paused: false },
      }));
    }
    const runner = this.runnerOf(session.id);
    await applyPendingConfig(this.deps.repo, runner, session);
    const previous = session.status;
    const turnsBefore = this.deps.repo.turnCount(session.id);
    // Messaging an archived agent session brings it back; an archived role session never gets
    // here (`send` refuses it) and would stay archived.
    this.deps.repo.update(session.id, (s) => ({
      ...s,
      status: "running",
      endedAt: null,
      archivedAt: s.role === "agent" ? null : (s.archivedAt ?? null),
    }));
    try {
      // Cleanup removed the worktree (§9), or a container session's start failed and took its
      // container with it: make it again, then resume through the provider.
      if (session.worktreeRemovedAt || this.needsSandbox(session)) {
        await this.deps.launcher.resume(this.deps.repo.get(session.id), input);
        return;
      }
      try {
        await runner.request({ name: "session.send", sessionId: session.id, input });
      } catch (error) {
        // The runner no longer hosts it (restart, stopped): resume through the provider.
        if (runnerErrorCode(error) !== "unknown_session") throw error;
        await this.deps.launcher.resume(this.deps.repo.get(session.id), input);
      }
    } catch (error) {
      // The runner answered too late (or the link dropped), but the turn this input started
      // already reached the server: it was delivered. Undoing it would show the session idle
      // under a running turn and send the message a second time (#657).
      if (mayHaveStarted(error) && this.deps.repo.turnCount(session.id) > turnsBefore) return;
      // Refused because the provider is running a turn: the session is running, so it stays so
      // and that turn's end delivers what waits. Anything else: back to how it was.
      if (!isTurnRunningError(error)) {
        this.deps.repo.update(session.id, (s) =>
          s.status === "running" ? { ...s, status: previous } : s,
        );
      }
      throw toServiceError(error);
    }
  }

  /**
   * Queue a message; `at` is a place reserved for it earlier (`Outbox.reserve`). A message from
   * CodeDen's own senders (a PM, the orchestrator, an automation…) that is already waiting
   * word for word from the same sender is not queued twice: the waiting one carries it (#657).
   * The user's messages are always queued.
   */
  private enqueue(
    id: string,
    input: UserInput,
    from: QueueSender,
    at?: string,
  ): SendMessageResponse {
    const session = this.deps.repo.get(id);
    const stored = this.externalize(session, input);
    const waiting =
      from !== "user" &&
      this.deps.outbox.list(id).some((m) => m.from === from && isDeepStrictEqual(m.input, stored));
    if (!waiting) this.deps.outbox.push(id, stored, from, at);
    return { status: "queued" };
  }

  /** Pasted images and files saved as artifacts: the form CodeDen stores (queued messages). */
  private externalize(session: Session, input: UserInput): UserInput {
    return this.deps.artifacts.externalizeAttachments(input, {
      sessionId: session.id,
      projectId: session.projectId,
    });
  }

  /**
   * Input handed to the runner: artifacts resolved to the file paths providers read, only the
   * session's own (and its project's shared ones, from a conflicting start).
   */
  private forRunner(session: Session, input: UserInput): UserInput {
    return this.deps.artifacts.resolveAttachments(this.externalize(session, input), {
      sessionId: session.id,
      projectId: session.projectId,
    });
  }

  private launchInBackground(
    id: string,
    input: UserInput | undefined,
    workspace: WorkspaceRequest,
    fork?: LaunchFork,
    attempts?: number,
  ) {
    const session = this.deps.repo.get(id);
    const prepared = input ? this.forRunner(session, input) : undefined;
    const promise = this.deps.launcher
      .launch(id, {
        input: prepared,
        workspace,
        ...(fork ? { fork } : {}),
        ...(attempts ? { attempts } : {}),
      })
      .finally(() => this.launching.delete(id));
    this.launching.set(id, promise);
  }

  /** A session of a `docker` project that has no container (its start failed). */
  private needsSandbox(session: Session): boolean {
    const sandboxes = this.deps.sandboxes;
    if (!sandboxes || session.runnerId) return false;
    try {
      return sandboxes.wants(
        session,
        session.projectId ? this.deps.projects.get(session.projectId) : null,
      );
    } catch {
      return false;
    }
  }

  /** The runner that hosts this session (`sessions.runnerId`, else the home runner). */
  private runnerOf(sessionId: string): RunnerPort {
    return runnerForSession(this.deps, sessionId);
  }

  /** A provider as loaded by the session's runner, or the home runner's without a session. */
  private provider(id: string, sessionId?: string): ProviderInfo | undefined {
    const runner = sessionId ? this.runnerOf(sessionId) : this.deps.runner;
    return runner.providers().find((p) => p.id === id);
  }

  /**
   * A new session's provider. One turned off in Settings → Providers is never chosen, and in a
   * project that blocks models that may train neither is a provider whose model may train when
   * the choice was automatic (#10): it is skipped, and when none is left the start waits.
   */
  private resolveProvider(req: StartSessionRequest, project: Project | null): string {
    const projectDefault = project ? projectDefaultProvider(project) : null;
    const loaded = this.deps.runner.providers().map((p) => p.id);
    const { disabled } = this.deps.settings.get().providers;
    const connected =
      this.deps.settings.get().worktrees.remoteOnly === "off" && this.deps.runner.isConnected();
    if (req.provider && req.provider !== "auto") {
      if (disabled.includes(req.provider)) {
        throw badRequest(
          `Provider ${req.provider} is turned off in Settings → Providers. Turn it on to start sessions on it.`,
          "provider_disabled",
        );
      }
      if (connected && !loaded.includes(req.provider)) {
        throw badRequest(
          `Provider ${req.provider} is not available. Loaded providers: ${loaded.join(", ") || "none"}`,
          "unknown_provider",
        );
      }
      return req.provider;
    }
    if (project && projectBlocksTraining(project)) {
      const configured = this.configuredAllowed(req, project, projectDefault, disabled, connected);
      if (configured) return configured;
    } else {
      const configured = this.configuredProvider(req.role, projectDefault);
      if (configured) return configured;
    }
    // Before the runner has listed its providers, take the first preferred one that's switched
    // on: a turned-off Claude must not read as "every provider is turned off".
    const order = autoOrder(loaded.length > 0 ? loaded : AUTO_ORDER);
    const auto = order.find(
      (id) =>
        !disabled.includes(id) &&
        modelAllowed(
          project,
          this.deps.runner.providers().find((p) => p.id === id),
          null,
        ),
    );
    if (auto) return auto;
    const enabled = order.filter((id) => !disabled.includes(id));
    if (project && projectBlocksTraining(project) && enabled.length > 0) {
      throw conflict(
        `No provider can take ${project.name} yet: every available provider's default model may train on what it is sent, and the project blocks models that may train. Wait for a provider whose default model does not may train, sign in to one, or allow may-train models for this project in Settings → General → “Block models that may train”.`,
        "model_may_train",
      );
    }
    throw badRequest(
      "Every provider is turned off in Settings → Providers. Turn one on to start a session.",
      "provider_disabled",
    );
  }

  /**
   * The configured provider (the project's default, else the role's) whose model may run in a
   * blocking project: its chosen model when it names one, else its default model (#10).
   */
  private configuredAllowed(
    req: StartSessionRequest,
    project: Project,
    projectDefault: string | null,
    disabled: readonly string[],
    connected: boolean,
  ): string | null {
    const loaded = this.deps.runner.providers();
    const roleDefault = this.deps.settings.get().providers[req.role];
    const candidates: { provider: string; model: string | null }[] = [];
    if (projectDefault) candidates.push({ provider: projectDefault, model: project.defaultModel });
    if (roleDefault.provider !== "auto")
      candidates.push({ provider: roleDefault.provider, model: roleDefault.model });
    for (const candidate of candidates) {
      if (disabled.includes(candidate.provider)) continue;
      if (connected && !loaded.some((p) => p.id === candidate.provider)) continue;
      const info = loaded.find((p) => p.id === candidate.provider);
      if (!modelAllowed(project, info, candidate.model)) continue;
      return candidate.provider;
    }
    return null;
  }

  /**
   * The provider that settings name for a role's new sessions: the project's default, else the
   * role's (`settings.providers.<role>`). Null when both leave it to Auto, or name a provider
   * the connected runner doesn't have or that is turned off in Settings.
   */
  configuredProvider(role: Session["role"], projectDefault: string | null): string | null {
    const available = this.deps.runner.providers().map((p) => p.id);
    const connected =
      this.deps.settings.get().worktrees.remoteOnly === "off" && this.deps.runner.isConnected();
    const { providers } = this.deps.settings.get();
    const roleDefault = providers[role].provider;
    for (const choice of [projectDefault, roleDefault === "auto" ? null : roleDefault]) {
      if (!choice || providers.disabled.includes(choice)) continue;
      if (!connected || available.includes(choice)) return choice;
    }
    return null;
  }

  private buildSession(
    req: StartSessionRequest,
    project: ReturnType<ProjectService["get"]> | null,
    work: { purpose: string; workKey: string; scope: Session["scope"]; queued: boolean },
  ): Session {
    const settings = this.deps.settings.get();
    const now = new Date().toISOString();
    const provider = this.resolveProvider(req, project);
    const preset: RoleDefaults =
      req.role === "agent" &&
      project?.defaultProvider === provider &&
      (project.defaultModel || project.defaultEffort || project.defaultSpeed)
        ? {
            provider,
            model: project.defaultModel,
            effort: project.defaultEffort,
            speed: project.defaultSpeed,
            models: [],
          }
        : settings.providers[req.role];
    const defaults = roleModelDefaults(preset, provider, this.provider(provider));
    // An automatic choice whose default model may train falls back to the provider's own
    // default (already checked by `resolveProvider`); an explicit model is refused below (#10).
    let model = req.model ?? defaults.model;
    let effort = req.effort ?? defaults.effort;
    if (!req.model && model && !modelAllowed(project, this.provider(provider), model)) {
      model = null;
      effort = null;
    }
    assertModelAllowed(project, this.provider(provider), model);
    const autonomy = req.autonomy ?? project?.autonomy ?? settings.autonomy.default;
    // A `docker` project's sessions run in containers, which no provider credentials reach yet.
    this.deps.sandboxes?.assertStartable(req.role, project, this.provider(provider));
    const boxIdentity = this.deps.sandboxes?.identityFor?.(req, project, this.provider(provider));
    this.assertReadOnlySupported(req.role, provider, autonomy);
    if (req.speed) assertSpeed(this.provider(provider), model, req.speed);
    // Either value is refused where plan mode doesn't exist, as for PATCH.
    if (req.planMode !== undefined) this.assertPlanModeSupported(req.role, provider);
    return {
      id: randomUUID(),
      projectId: req.projectId,
      role: req.role,
      parentSessionId: req.parentSessionId ?? null,
      startedBy: req.startedBy,
      ...(boxIdentity ? { boxIdentity } : {}),
      purpose: work.purpose,
      workKey: work.workKey,
      scope: work.scope,
      progress: null,
      title: req.title ?? null,
      provider,
      model,
      effort,
      speed:
        req.speed !== undefined
          ? req.speed
          : preset.provider === provider && (!req.model || req.model === preset.model)
            ? supportedSpeed(this.provider(provider), defaults.model, preset.speed)
            : null,
      autonomy,
      planMode: req.planMode ?? false,
      // Frozen now, from the project's own folder (§9 Project checks).
      checks: freezeChecks(project?.path, req.role, {
        untilPass: req.untilChecksPass,
        maxRounds: req.checkRounds,
      }),
      status: work.queued ? "queued" : "starting",
      cwd: project?.path ?? ".",
      worktreePath: null,
      branch: null,
      baseBranch: null,
      issue: req.issue ?? null,
      pr: null,
      resumeToken: null,
      runnerId: null,
      automationRunId: null,
      rootThreadId: null,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    };
  }

  private missing(id: string): never {
    throw new ServiceError(404, "session_not_found", `No session ${id}`);
  }
}

/**
 * The model and effort a new session takes from its role's defaults (Settings > Providers):
 * only on the role's own provider, whose model they name. A session on any other provider (a
 * cross-provider reviewer, a fallback builder, a start naming only a provider) gets null, that
 * provider's own default model and effort. The effort is left out where the provider has none.
 */
function roleModelDefaults(
  defaults: RoleDefaults,
  provider: string,
  info: ProviderInfo | undefined,
): Pick<Session, "model" | "effort"> {
  if (defaults.provider !== provider) return { model: null, effort: null };
  // An unknown provider (runner not connected yet) is let through, as for plan mode.
  const hasEffort = info?.capabilities.reasoningEffort ?? true;
  return { model: defaults.model, effort: hasEffort ? defaults.effort : null };
}

function fallbackMeta(): StoredStartMeta {
  return { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] };
}

/** Only allow an explicit speed for a model the runner advertises it on. */
function assertSpeed(
  provider: ProviderInfo | undefined,
  model: string | null,
  speed: NonNullable<Session["speed"]>,
) {
  if (!supportedSpeed(provider, model, speed)) {
    throw badRequest(
      "This model does not offer the selected speed. Refresh models and try again.",
      "speed_unsupported",
    );
  }
}
