import {
  isActiveSession,
  type QueuedMessage,
  type ReasoningEffort,
  type RoleSessionsRef,
  type Session,
  type Settings,
  StartSessionRequest,
} from "@codeden/contracts";
import type { Db } from "../../db/client";
import type { SettingsStore } from "../../settings-store";
import { conflict, ServiceError } from "../errors";
import type { InboxService } from "../inbox-service";
import { projectDefaultProvider } from "../projects/project-config";
import type { ProjectService } from "../projects/project-service";
import type { RunnerPort } from "../runner-port";
import { assertProjectActive } from "../sessions/archived-project";
import type { SessionRepo, StoredStartMeta } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import {
  FAILED_START_RETRY_MS,
  limitReset,
  type RoleFallback,
  type RoleFallbackCause,
} from "./role-fallback";
import { freshRefusal, isOpenRequest } from "./role-fresh";
import { allRoleSessionIds, findRoleSession, roleSessionRefs } from "./role-queries";

export type OrchestrationRole = "orchestrator" | "pm";

/**
 * Why a role's session is replaced: its provider setting moved, a person started fresh, its
 * provider hit its usage limit (`limit`), that limit has reset (or an unavailable endpoint's
 * skip passed) and the role goes back, or its start failed on that provider (`failed`) and it
 * moves to another one.
 */
export type ReplaceReason = "moved" | "fresh" | "limit" | "reset" | "failed";

/** A fallback after a usage limit: the target that takes over, and the message to send again. */
export interface FallbackPlan {
  provider: string;
  /** The model to run there; null: the provider's default. */
  model?: string | null;
  effort?: ReasoningEffort | null;
  fallback: RoleFallback;
  /** The message of the turn that failed, sent first on the new session. */
  first?: Pick<QueuedMessage, "input" | "from">;
}

/** How a role's session is replaced: why, and where the new one starts when not as settings say. */
type Replacement = {
  why: ReplaceReason;
  /**
   * Whether the change may still be made: the switch that asked for it was abandoned (timeout,
   * Stop, new message) meanwhile. Checked before each step that can't be taken back; a
   * retirement it crossed is put back.
   */
  alive?: () => boolean;
  /** For a reset: why the role left home, so the move-back notice says what actually happened. */
  cause?: RoleFallbackCause;
} & Partial<FallbackPlan>;

const MOVED: Replacement = { why: "moved" };

const EMPTY_META: StoredStartMeta = {
  workspaceMode: "repo_root",
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

const keyOf = (role: OrchestrationRole, projectId: string | null) => `${role}:${projectId ?? ""}`;

/**
 * The long-lived role sessions (§8.1): one orchestrator (cwd `<home>/orchestrator/`) and one
 * PM per project (cwd: the project root, read-only). Created lazily on first use; afterwards
 * the same session is reused and, when the runner no longer hosts it, resumed through its
 * provider resume token. Provider, model and effort come from `settings.providers.<role>`.
 *
 * A session can't change provider, so a role moves to another one with a fresh session: when
 * the role's provider setting is changed to a provider other than the one the role session
 * runs on, that session is retired (stopped and archived, its transcript kept) once no turn is
 * running, and the next use of the role starts a new one on the chosen provider. Messages
 * waiting in the retired session's queue move to the new one, which is then started at once.
 * A person can also start the role over ("Start fresh", `startFresh`): the same change, with
 * the new session started at once. A retired session stays archived and read-only.
 *
 * With `settings.providers.autoSwitchOnLimit`, a role whose provider hit its usage limit moves
 * to a fallback provider the same way (`fallBack`, called by `RoleLimitSwitch`), and its next
 * use after the limit has reset moves it back.
 */
export class RoleSessions {
  /** The change of a role's session under way (retire, create or both), by role key. */
  private readonly changing = new Map<string, Promise<Session | undefined>>();
  /**
   * Role sessions retired with nothing to hand over, by role key, until the role's next session
   * is created: `onMoved` then names the session it replaces.
   */
  private readonly retired = new Map<string, { session: Session; plan: Replacement }>();
  /** The last `applyProviderSettings` run: they follow each other. */
  private applying: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      db: Db;
      repo: SessionRepo;
      sessions: SessionService;
      inbox: Pick<InboxService, "list" | "close">;
      projects: ProjectService;
      settings: Pick<SettingsStore, "get">;
      /** The home runner: its providers are the ones a role can move to. */
      runner: Pick<RunnerPort, "isConnected" | "providers">;
      /** A role's retired session was replaced by a new one (which took over its queue). */
      onMoved?: (from: Session, to: Session, why: ReplaceReason, cause?: RoleFallbackCause) => void;
      /**
       * A role session whose start failed (it never ran a turn): the next use asks for a way to
       * move it to another ready provider, or to tell its owner what to fix. Returns the role's
       * session after that (the same one when it stayed). Never throws.
       */
      onStartFailed?: (session: Session) => Promise<Session | undefined>;
      now?: () => number;
      log?: (message: string) => void;
    },
  ) {}

  /** The current role session (the latest that isn't retired), if any. */
  find(role: OrchestrationRole, projectId: string | null): Session | undefined {
    return findRoleSession(this.deps.db, role, projectId);
  }

  /** Ids of every orchestrator and PM session (to keep them out of work digests). */
  roleSessionIds(): Set<string> {
    return allRoleSessionIds(this.deps.db);
  }

  /** Current role sessions, for the snapshot. */
  refs(): RoleSessionsRef {
    return roleSessionRefs(this.deps.db);
  }

  /** The current role sessions: the orchestrator's and every project's PM. */
  private current(): Session[] {
    const ref = this.refs();
    const ids = [ref.orchestrator, ...Object.values(ref.pms)].filter((id) => id !== null);
    return ids.flatMap((id) => this.deps.repo.find(id)?.session ?? []);
  }

  /**
   * The provider this role session moves to, or null while it stays. Only a change of the role's
   * own setting (`settings.providers.<role>.provider`) moves a session: it is compared with the
   * value the session was started under (`StoredStartMeta.roleProvider`). A project's default
   * provider changing, or a session from before that value was recorded, moves nothing.
   *
   * A changed setting that doesn't move the session is settled (recorded as seen) when it
   * leaves the choice to Auto, or when a new session would start on the provider this one
   * already runs on. It stays open while it can't be judged: the runner is away, so its
   * providers aren't known, or it doesn't have the named provider (yet).
   */
  private moveTarget(session: Session): string | null {
    const under = this.deps.repo.find(session.id)?.startMeta?.roleProvider;
    const setting = this.deps.settings.get().providers[session.role].provider;
    if (under === undefined || under === setting) return null;
    const { runner } = this.deps;
    if (!runner.isConnected()) return null;
    if (setting !== "auto" && !runner.providers().some((p) => p.id === setting)) return null;
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const target =
      setting === "auto"
        ? null
        : this.deps.sessions.configuredProvider(
            session.role,
            project ? projectDefaultProvider(project) : null,
          );
    if (target && target !== session.provider) return target;
    this.recordSetting(session.id, setting);
    return null;
  }

  /** Record the setting a session was checked against; a fallback it ran as ends with it. */
  private recordSetting(sessionId: string, roleProvider: string): void {
    this.deps.repo.setStartMeta(sessionId, (meta) => ({
      ...(meta ?? EMPTY_META),
      roleProvider,
      fallback: null,
    }));
  }

  /** Whether the runner has `provider` and it isn't turned off in Settings → Providers. */
  private loaded(provider: string): boolean {
    return (
      this.deps.runner.providers().some((p) => p.id === provider) &&
      !this.deps.settings.get().providers.disabled.includes(provider)
    );
  }

  /**
   * How the session is to be replaced now, or null while it stays: its role's setting moved, or
   * it runs on a fallback whose time is over (back to the target it left, if the runner still
   * has it, else as settings say). Never while a turn is under way.
   */
  private retirement(session: Session): Replacement | null {
    if (isActiveSession(session) || this.deps.sessions.isDelivering(session.id)) return null;
    const required = this.deps.settings.get().worktrees.remoteOnly;
    if (
      required !== "off" &&
      session.workspace?.backend !== required &&
      !session.workspace?.waiting
    )
      return MOVED;
    if (this.moveTarget(session) !== null) return MOVED;
    const fallback = this.deps.repo.find(session.id)?.startMeta?.fallback;
    if (!fallback || !this.deps.runner.isConnected()) return null;
    if (!limitReset(fallback, this.deps.now?.() ?? Date.now())) return null;
    const model = fallback.homeModel ?? null;
    const cause = fallback.cause;
    // Back on the provider it never left: only its model changes, in place (its history stays).
    if (fallback.home === session.provider) {
      return model !== (session.model ?? null)
        ? { why: "reset", provider: fallback.home, model, cause }
        : null;
    }
    return { why: "reset", provider: fallback.home, model, cause };
  }

  /**
   * Retire a role session (stop and archive it, its transcript kept) and return the messages
   * that were waiting in its queue, which move to the role's new session. Its open approvals
   * and questions are dismissed, as stopping any session does. Its open failed runs are
   * dismissed too: their Retry would message the retired conversation, which stays archived.
   */
  private async retire(session: Session, why: ReplaceReason): Promise<QueuedMessage[]> {
    const queued = await this.deps.sessions.stopKeepingQueue(session.id);
    const reason = why === "fresh" ? "started fresh" : "moved to another provider";
    for (const item of this.deps.inbox.list({ sessionId: session.id })) {
      if (item.kind !== "run_failed") continue;
      this.deps.inbox.close(item, "dismissed", { reason });
    }
    this.deps.repo.update(session.id, (s) =>
      s.archivedAt ? s : { ...s, archivedAt: new Date().toISOString() },
    );
    return queued;
  }

  /**
   * Retire `existing` (when given) and start the role's new session, which takes over the
   * queued messages in their order, each with its sender. With `always` false a new session
   * is started only when there is something to hand over; otherwise the role shows as not
   * started until its next message or wake.
   *
   * If the new session can't be started, the messages go back to the old one, which stays the
   * role's session: nothing queued is lost, and the move is tried again on the next use. A
   * fresh start or a fallback (`why` "fresh", "limit") that can't begin always leaves the old
   * session as it was.
   */
  private async replace(
    existing: Session | undefined,
    role: OrchestrationRole,
    projectId: string | null,
    always: boolean,
    given: Replacement = MOVED,
  ): Promise<Session | undefined> {
    const alive = given.alive ?? (() => true);
    // A reset on the provider the session never left: change its model in place, history kept.
    if (existing && given.why === "reset" && given.provider === existing.provider) {
      const updated = await this.deps.sessions.update(existing.id, {
        model: given.model ?? null,
        effort: given.effort ?? null,
      });
      this.deps.repo.setStartMeta(existing.id, (meta) => ({
        ...(meta ?? EMPTY_META),
        fallback: null,
      }));
      this.deps.onMoved?.(existing, updated, given.why, given.cause);
      return updated;
    }
    const key = keyOf(role, projectId);
    if (!alive()) return undefined;
    const queued = existing ? await this.retire(existing, given.why) : [];
    if (existing) this.retired.set(key, { session: existing, plan: given });
    if (!alive()) {
      // Abandoned while the session was retired: the role keeps it, and the automatic retry
      // continues the failed turn there.
      this.restore(existing, queued, key);
      return undefined;
    }
    if (!always && queued.length === 0) return undefined;
    // A role retired earlier with nothing to hand over is created as that change planned it.
    const replaced = this.retired.get(key);
    const plan = existing ? given : (replaced?.plan ?? given);
    let created: Session;
    try {
      created = await this.create(role, projectId, plan);
    } catch (error) {
      // A move the role needed (fresh, a limit or a failed start) keeps the old session when
      // the new one can't be made; a plain settings move waits for its next message or wake.
      if (
        existing &&
        (queued.length > 0 ||
          given.why === "fresh" ||
          given.why === "limit" ||
          given.why === "failed")
      ) {
        this.restore(existing, queued, key);
      }
      throw error;
    }
    if (!alive()) {
      // Abandoned while the new session started: nothing was sent to it, so it is stopped and
      // retired again, and the old one put back. Only archiving it would leave a session that
      // is still active (created, queued, starting) blocking every later start of the role as
      // a conflict.
      await this.deps.sessions.stop(created.id).catch(() => {});
      this.deps.repo.update(created.id, (s) => ({ ...s, archivedAt: new Date().toISOString() }));
      this.restore(existing, queued, key);
      return undefined;
    }
    this.deps.sessions.adoptQueued(created.id, [...(plan.first ? [plan.first] : []), ...queued]);
    this.retired.delete(key);
    if (replaced) this.deps.onMoved?.(replaced.session, created, plan.why, plan.cause);
    return created;
  }

  /**
   * Undo a retirement an abandoned change no longer wants: the old session is the role's again
   * and its queued messages go back. It was stopped; the next message resumes it.
   */
  private restore(existing: Session | undefined, queued: QueuedMessage[], key: string): void {
    if (existing) {
      this.deps.repo.update(existing.id, (s) => (s.archivedAt ? { ...s, archivedAt: null } : s));
      // The way home was due but didn't get there (it could not start again, or the change was
      // abandoned): push its probe out, so the next use doesn't try it again at once.
      this.pushProbe(existing.id);
    }
    this.deps.sessions.restoreQueued(queued);
    this.retired.delete(key);
  }

  /** Move a due fallback's return time out by one probe, keeping its home and limits. */
  private pushProbe(sessionId: string): void {
    const now = this.deps.now?.() ?? Date.now();
    this.deps.repo.setStartMeta(sessionId, (meta) => {
      const fallback = meta?.fallback;
      if (!meta || !fallback?.until || Date.parse(fallback.until) > now) return meta ?? EMPTY_META;
      return {
        ...meta,
        fallback: { ...fallback, until: new Date(now + FAILED_START_RETRY_MS).toISOString() },
      };
    });
  }

  /**
   * Run `work` as the one change of this role's session: until it ends, every `ensure` of the
   * role waits for it instead of retiring or creating a session of its own.
   */
  private exclusive(
    key: string,
    work: () => Promise<Session | undefined>,
  ): Promise<Session | undefined> {
    const run = work().finally(() => this.changing.delete(key));
    this.changing.set(key, run);
    return run;
  }

  /**
   * The settings changed: retire the role sessions whose provider was switched, one after the
   * other. A session with a turn under way (or on its way to the runner) stays until it is
   * checked again, on the role's next message or wake. `previous` is the provider settings
   * before the change: a role session from before the setting was recorded on sessions takes
   * its value from there, so this change moves it like any other.
   *
   * The settings request doesn't wait for the returned promise (stopping a session can take a
   * while); it never rejects, and failures are logged.
   */
  applyProviderSettings(previous?: Settings["providers"]): Promise<void> {
    if (previous) {
      for (const session of this.current()) {
        if (this.deps.repo.find(session.id)?.startMeta?.roleProvider !== undefined) continue;
        this.recordSetting(session.id, previous[session.role].provider);
      }
    }
    const run = this.applying.then(() => this.retireMoved());
    this.applying = run;
    return run;
  }

  private async retireMoved(): Promise<void> {
    const ref = this.refs();
    const roles: [OrchestrationRole, string | null][] = [
      ["orchestrator", null],
      ...Object.keys(ref.pms).map((id): [OrchestrationRole, string] => ["pm", id]),
    ];
    for (const [role, projectId] of roles) {
      try {
        const key = keyOf(role, projectId);
        // A change of this role's session is under way: it checked the settings itself.
        if (this.changing.has(key)) continue;
        const session = this.find(role, projectId);
        const plan = session && this.retirement(session);
        if (!session || !plan) continue;
        await this.exclusive(key, () => this.replace(session, role, projectId, false, plan));
      } catch (error) {
        this.deps.log?.(`role sessions: could not move the ${role} session: ${String(error)}`);
      }
    }
  }

  /**
   * The role session, created when missing or when its provider was switched in settings.
   * Retiring the old session and creating the new one are a single change under the role's
   * key: nothing is awaited between looking the session up and taking the key, so concurrent
   * callers (a wake and a message just after the setting changed) all get the same session.
   */
  async ensure(role: OrchestrationRole, projectId: string | null): Promise<Session> {
    const key = keyOf(role, projectId);
    for (;;) {
      const pending = this.changing.get(key);
      if (pending) {
        // A retirement that started no session leaves the role to be created here.
        const session = await pending;
        if (session) return session;
        continue;
      }
      const existing = this.find(role, projectId);
      const plan = existing && this.retirement(existing);
      if (existing && !plan) {
        const recovered = await this.recover(existing);
        if (recovered) return recovered;
        // Another caller may have replaced the role while it recovered: start over from the
        // role's session now (or create one), never use the one it retired.
        if (this.find(role, projectId)?.id !== existing.id) continue;
        return existing;
      }
      const session = await this.exclusive(key, () =>
        this.replace(existing, role, projectId, true, plan ?? MOVED),
      );
      if (session) return session;
    }
  }

  /**
   * A role session that failed before its first turn is not used again on the same provider:
   * `onStartFailed` moves it to another ready one, or tells its owner once what to fix. A
   * session that ran a turn is not a failed start (its failure comes from that turn), and a
   * stopped or idle one is left as it is.
   */
  private async recover(session: Session): Promise<Session | undefined> {
    const recover = this.deps.onStartFailed;
    if (!recover || session.status !== "failed") return undefined;
    if (this.deps.repo.turnCount(session.id) > 0) return undefined;
    const recovered = await recover(session);
    // Another caller may have moved or replaced it while this one decided: the role's session
    // now is the one to use, and a recovery never hands back one that was retired meanwhile.
    const current = this.find(session.role as OrchestrationRole, session.projectId);
    if (current && current.id !== session.id) return current;
    return recovered?.archivedAt ? undefined : recovered;
  }

  /**
   * The role's provider hit its usage limit (§8.1) or failed to start it (`why` "failed"):
   * replace `session`, the role's current one, with a new one on `plan.provider`, as one step
   * with a provider move, and send the failed turn's message again there, ahead of what waited
   * in the queue. Undefined (nothing changed) when the session is no longer the role's, is
   * changing, or runs a turn again. `alive` says whether the switch that asked is still
   * deciding: once it is false, nothing more is sent and a retirement it crossed is put back.
   */
  async fallBack(
    session: Session,
    plan: FallbackPlan,
    alive?: () => boolean,
    why: ReplaceReason = "limit",
  ): Promise<Session | undefined> {
    const role = session.role as OrchestrationRole;
    const key = keyOf(role, session.projectId);
    const current = this.find(role, session.projectId);
    if (this.changing.has(key) || current?.id !== session.id) return undefined;
    if (isActiveSession(current) || this.deps.sessions.isDelivering(current.id)) return undefined;
    return this.exclusive(key, () =>
      this.replace(current, role, session.projectId, true, { why, ...plan, alive }),
    );
  }

  /**
   * "Start fresh" (§8.1, a person's action): archive the role's current session (stopped, its
   * transcript kept, read-only) and start a new one under the same work key, on the provider
   * and model the settings name. It is the same single change as a provider move (`replace`),
   * so a message or wake meanwhile waits for it and gets the new session; messages waiting in
   * the old session's queue move over. Refused while a turn runs or a question or approval is
   * open (`freshRefusal`), and when `sessionId` is no longer the role's current session (a
   * second click, or the role changed meanwhile).
   */
  async startFresh(
    role: OrchestrationRole,
    projectId: string | null,
    sessionId: string,
  ): Promise<{ session: Session; archived: Session }> {
    const key = keyOf(role, projectId);
    const name = role === "pm" ? "PM" : "orchestrator";
    if (this.changing.has(key)) {
      throw conflict(`The ${name}'s session is changing right now. Try again in a moment.`);
    }
    const existing = this.find(role, projectId);
    if (!existing || existing.id !== sessionId) {
      throw conflict(`This is no longer the ${name}'s current conversation`, "not_current");
    }
    // An archived project's PM is read-only: refused before anything is stopped.
    assertProjectActive(this.deps.projects, existing);
    const refusal = freshRefusal(existing, {
      delivering: this.deps.sessions.isDelivering(existing.id),
      openRequests: this.deps.inbox.list({ sessionId: existing.id }).filter(isOpenRequest).length,
    });
    if (refusal) throw refusal;
    const session = await this.exclusive(key, () =>
      this.replace(existing, role, projectId, true, { why: "fresh" }),
    );
    if (!session) throw new ServiceError(500, "role_session_missing", "Role session vanished");
    return { session, archived: this.deps.repo.get(existing.id) };
  }

  /** Start the role's session: as settings say, or on the plan's provider while it is loaded. */
  private async create(
    role: OrchestrationRole,
    projectId: string | null,
    plan: Replacement = MOVED,
  ): Promise<Session> {
    const project = role === "pm" && projectId ? this.deps.projects.get(projectId) : null;
    if (role === "pm" && !project) {
      throw new ServiceError(400, "project_required", "A PM needs a project");
    }
    const request = StartSessionRequest.parse({
      projectId: role === "pm" ? (projectId as string) : null,
      role,
      workspace: { mode: "repo_root" },
      purpose: project ? `Project manager for ${project.name}` : "Orchestrator",
      workKey: project ? `pm:${project.slug}` : "orchestrator:main",
      startedBy: { kind: "user" },
      title: project ? `PM · ${project.name}` : "Orchestrator",
      autonomy: "auto",
      ...(plan.provider &&
        this.loaded(plan.provider) && {
          provider: plan.provider,
          ...(plan.model && { model: plan.model }),
          ...(plan.effort && { effort: plan.effort }),
        }),
    });
    const result = await this.deps.sessions.start(request);
    if (result.status !== "started") {
      throw new ServiceError(409, "role_session_conflict", `Could not start the ${role} session`);
    }
    const session = this.find(role, projectId);
    if (!session) throw new ServiceError(500, "role_session_missing", "Role session vanished");
    const { fallback } = plan;
    // Back on the target it left (its limit reset before the fallback's own): no fallback now.
    const home =
      fallback &&
      session.provider === fallback.home &&
      (session.model ?? null) === (fallback.homeModel ?? null);
    if (fallback && session.provider === plan.provider) {
      this.deps.repo.setStartMeta(session.id, (meta) => ({
        ...(meta ?? EMPTY_META),
        fallback: home ? null : fallback,
      }));
    }
    return session;
  }
}
