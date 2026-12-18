import {
  type AgentEventOf,
  agentEventToNewEvent,
  type InboxItem,
  PROVIDER_SWITCH_CODE,
  type ProviderInfo,
  type ProviderSwitchData,
  projectBlocksTraining,
  type QueuedMessage,
  type RawEventEnvelope,
  type Session,
  type UserInput,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import type { SettingsStore } from "../../settings-store";
import { errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import { projectDefaultProvider } from "../projects/project-config";
import type { ProjectService } from "../projects/project-service";
import { effortFor, findModel } from "../providers/model-choice";
import type { RunnerPort } from "../runner-port";
import { type ContinuationOwner, continueMessage } from "../sessions/auto-retry";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import {
  afterLimit,
  earliestLimit,
  type ModelTarget,
  pickTarget,
  type RoleFallback,
  type RoleFallbackCause,
  roleName,
  sameTarget,
  switchText,
  targetKey,
  targetName,
} from "./role-fallback";
import type { ReplaceReason, RoleSessions } from "./role-sessions";

export interface RoleLimitSwitchDeps {
  store: Pick<EventStore, "append">;
  repo: Pick<SessionRepo, "find" | "setStartMeta" | "limitWaits">;
  roles: Pick<RoleSessions, "fallBack">;
  inbox: Pick<InboxService, "put"> & Partial<Pick<InboxService, "find">>;
  projects: Pick<ProjectService, "get">;
  settings: Pick<SettingsStore, "get">;
  /** The home runner: only a provider it loaded can take a role over. */
  runner: Pick<RunnerPort, "providers">;
  /**
   * A provider's readiness line for people, from the runner's detection ("Codex is not signed
   * in: run `codex login`"), for the notice when no provider can start a role.
   */
  providerMessage?: (provider: string) => string | null;
  /** Sending a message again on the same session, and changing its model in place. */
  sessions: Pick<SessionService, "update" | "adoptQueued" | "isDelivering">;
  /**
   * Who continues a failed turn. The switch holds the turn while it decides (its readiness
   * check and model update are asynchronous), then says whether it took it over or not, so the
   * automatic retry never sends a second continuation for the same failure.
   */
  continuations?: ContinuationOwner;
  /**
   * Ids of the providers that can run new work now (installed and signed in). Without it, or
   * when it fails, every loaded provider counts as ready.
   */
  ready?: () => Promise<string[]>;
  /** The user's IANA timezone, for the reset time in the notice. */
  timezone: () => string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** How long a switch may hold a failed turn before it releases it (default `SWITCH_TIMEOUT_MS`). */
  switchTimeoutMs?: number;
  log?: (message: string) => void;
}

type Sent = Pick<QueuedMessage, "input" | "from">;
type TurnRef = { threadId: string; turnId: string };

/** The limit a switch under way acts on. */
interface LimitHit {
  retryAt: string | null;
  at: TurnRef;
  error: AgentEventOf<"turn.failed">["error"];
  /** A Stop, an archive or a new message took the turn over while the switch decided. */
  cancelled?: boolean;
  reason: "usage_limit" | "provider_unavailable";
  /** The message sent to the session when the failure arrived, to send again on a switch. */
  first?: Sent;
}

/** How long a model that just failed as unavailable is skipped for (it may come back). */
export const UNAVAILABLE_SKIP_MS = 5 * 60_000;

/** The longest delay a timer takes (about 24.8 days): Node fires a longer one at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** A retry armed at a limit reset, in steps when the reset is further out than a timer takes. */
interface ArmedRetry {
  /** The timer armed now: a wait armed in steps replaces it after each step. */
  timer: unknown;
  cancelled: boolean;
}

const EMPTY_META = {
  workspaceMode: "repo_root" as const,
  workspaceFallback: null,
  forced: null,
  queuedBehind: [],
};

/**
 * How long a switch may hold a failed turn before it lets the automatic retry go on. The
 * switch's own steps (a provider readiness check, a model update) take seconds; a hung one
 * must not hold the turn, or every switch after it, forever.
 */
export const SWITCH_TIMEOUT_MS = 2 * 60_000;

/** The inbox item about a role's provider switch: one per role, replaced by its next switch. */
export function switchInboxId(role: Session["role"], projectId: string | null): string {
  return role === "pm"
    ? `inbox:provider-switch:pm:${projectId}`
    : "inbox:provider-switch:orchestrator";
}

/** The inbox item about a role that can't start: one per role, project and failing provider. */
function startNoticeId(session: Pick<Session, "role" | "projectId" | "provider">): string {
  return `inbox:role-start:${session.role}:${session.projectId ?? ""}:${session.provider}`;
}

/**
 * "Switch provider automatically when a limit is hit" (§8.1, `settings.providers
 * .autoSwitchOnLimit`, on by default). When the root turn of the orchestrator's, a PM's or an
 * agent session fails as `usage_limit`, the target that hit it (provider and model) is marked
 * limited and the work moves to the next model of the role's ordered list
 * (`settings.providers.<role>.models`), then to the provider's other models and, for a role, to
 * other providers. A move to another model of the same provider changes the session in place
 * (its history, branch and task stay); a move to another provider replaces the role session
 * (`RoleSessions.fallBack`). The failed turn's message is sent again on the new target.
 *
 * Every model limited: the message is kept and tried again when the earliest limit resets
 * (the notice says when). A sign-in error or a broken prompt never causes a switch: only a
 * usage limit does. Agent sessions move models on their provider only; another provider is a
 * handoff, which they wait for the user (or the auto-retry) to make. Once an agent has moved,
 * its failed turn is continued at once on the new model (the auto-retry's message), instead
 * of waiting for the old model's limit to reset.
 */
export class RoleLimitSwitch {
  /** The last message sent to each role session, to send again if its turn hits a limit. */
  private readonly lastSent = new Map<string, Sent>();
  /** Notices for a new role session, shown in its first turn. */
  private readonly pending = new Map<string, { data: ProviderSwitchData; message: string }>();
  /** The limits that hit each session, in arrival order: every queued switch acts on its own. */
  private readonly hits = new Map<string, LimitHit[]>();
  /** Messages waiting for every model's limit to reset, by session. */
  private readonly waiting = new Map<
    string,
    { timer: ArmedRetry; first: Sent | undefined; at: string | null; fallback: RoleFallback }
  >();
  /** A switch's timeout still armed, with what abandons it: shutdown clears them all. */
  private readonly switchTimeouts = new Map<unknown, () => void>();
  /** Configured models already reported as removed, by session and target. */
  private readonly noticedRemoved = new Set<string>();
  /** Failing providers already reported as unable to start a role, by role, project and provider. */
  private readonly noticedStarts = new Set<string>();
  private work: Promise<void> = Promise.resolve();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly switchTimeoutMs: number;

  constructor(private readonly deps: RoleLimitSwitchDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.switchTimeoutMs = deps.switchTimeoutMs ?? SWITCH_TIMEOUT_MS;
  }

  /** A message is on its way to a role session (before the digest is added to it). */
  sending(session: Session, input: UserInput, from: QueuedMessage["from"]): void {
    if (session.role !== "agent") this.lastSent.set(session.id, { input, from });
    this.cancelWaiting(session.id);
    // The user has moved on: a switch still deciding the failed turn must not continue it.
    if (from === "user") this.cancelSwitch(session.id);
  }

  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.sessionId) continue;
      if (e.type === "agent.turn.started") {
        const event = e.payload as AgentEventOf<"turn.started">;
        const waiting = this.pending.get(e.sessionId);
        if (!waiting) continue;
        this.pending.delete(e.sessionId);
        this.notice(e.sessionId, event, waiting.data, waiting.message);
      } else if (e.type === "agent.turn.failed") {
        const event = e.payload as AgentEventOf<"turn.failed">;
        const session = this.deps.repo.find(e.sessionId)?.session;
        if (!session || session.archivedAt) continue;
        if (session.rootThreadId && session.rootThreadId !== event.threadId) continue;
        const kind = event.error.kind;
        if (kind !== "usage_limit" && kind !== "provider_unavailable") continue;
        if (!this.deps.settings.get().providers.autoSwitchOnLimit) continue;
        const hit: LimitHit = {
          retryAt: event.error.retryAt ?? null,
          at: { threadId: event.threadId, turnId: event.turnId },
          error: event.error,
          reason: kind,
          first: this.lastSent.get(session.id),
        };
        this.rememberHit(session.id, hit);
        // Held before any await: the automatic retry must not send its continuation while this
        // switch is still deciding (a reset already past makes its timer due at once).
        this.deps.continuations?.hold(session.id, event.turnId);
        this.work = this.work
          .then(() => this.run(session.id, event.turnId, hit))
          .catch((error) => {
            this.deps.continuations?.release(session.id, event.turnId);
            this.deps.log?.(`provider switch: ${errorMessage(error)}`);
          })
          .finally(() => this.forgetHit(session.id, hit));
      } else if (e.type === "session.updated") {
        // A stopped or archived session is not tried again when its limit resets (a new
        // message or Stop ends the wait, as it ends the automatic retry), and a switch still
        // deciding its failed turn gives it up.
        const updated = (e.payload as { session: Session }).session;
        if (updated.status === "stopped" || updated.archivedAt) {
          this.cancelSwitch(e.sessionId);
          this.cancelWaiting(e.sessionId);
        }
      }
    }
  }

  /** Resolves once the switches started so far are done (tests). */
  idle(): Promise<void> {
    return this.work;
  }

  /**
   * Server start: arm again the waits a restart interrupted. Their timers and messages lived in
   * memory; each wait is kept with its session's start metadata, so it is read back here and
   * tried at (or right after) its reset instead of being dropped.
   */
  rearm(): void {
    const now = this.deps.now?.() ?? Date.now();
    for (const { session, wait } of this.deps.repo.limitWaits()) {
      const at = Date.parse(wait.at);
      // A wait from an earlier build may miss the state it acts on; the saved fallback covers
      // it. Without either, its message goes back to the queue rather than being lost.
      const fallback =
        wait.fallback ?? this.deps.repo.find(session.id)?.startMeta?.fallback ?? null;
      if (!Number.isFinite(at) || !fallback) {
        if (wait.first) this.deps.sessions.adoptQueued(session.id, [wait.first]);
        this.clearWait(session.id);
        continue;
      }
      const timer = this.armRetry(session.id, Math.max(0, at - now));
      this.waiting.set(session.id, {
        timer,
        first: wait.first ?? undefined,
        at: wait.at,
        fallback,
      });
    }
  }

  dispose(): void {
    // A pending switch's timeout must not keep the server alive on shutdown: clear it and let
    // the switch go (the turn returns to the automatic retry, which does nothing once stopped).
    for (const [timer, abandon] of this.switchTimeouts) {
      this.clearTimer(timer);
      abandon();
    }
    this.switchTimeouts.clear();
    for (const entry of this.waiting.values()) this.cancelRetry(entry.timer);
    this.waiting.clear();
  }

  /** Whether the session's project blocks models that may train (#10); a missing project does not. */
  private blocksTraining(session: Session): boolean {
    if (!session.projectId) return false;
    try {
      return projectBlocksTraining(this.deps.projects.get(session.projectId));
    } catch {
      return false;
    }
  }

  /** The ordered targets a role may run on: its default, its list, then its project's default. */
  private chain(session: Session): ModelTarget[] {
    const settings = this.deps.settings.get().providers;
    const defaults = settings[session.role];
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const list: ModelTarget[] = [];
    const push = (target: ModelTarget) => {
      if (!list.some((t) => sameTarget(t, target))) list.push(target);
    };
    if (defaults.provider !== "auto")
      push({ provider: defaults.provider, model: defaults.model, effort: defaults.effort });
    // A project's own list replaces the role's for its sessions.
    const projectList = project ? settings.projectModels[project.id]?.[session.role] : undefined;
    const models = projectList && projectList.length > 0 ? projectList : defaults.models;
    for (const m of models) push({ provider: m.provider, model: m.model, effort: m.effort });
    const projectDefault = project ? projectDefaultProvider(project) : null;
    if (projectDefault)
      push({
        provider: projectDefault,
        model: project?.defaultModel ?? null,
        effort: project?.defaultEffort ?? null,
      });
    return list;
  }

  /**
   * The targets a session tries next, in order: the role's chain after the current target
   * (same provider first: a model change there keeps the session's history), then every other
   * model of the current provider, then the rest of the chain.
   */
  private preferred(session: Session): ModelTarget[] {
    const current: ModelTarget = { provider: session.provider, model: session.model };
    const chain = this.chain(session);
    const at = chain.findIndex((t) => sameTarget(t, current));
    const ordered = at >= 0 ? [...chain.slice(at + 1), ...chain.slice(0, at)] : chain;
    const provider = this.deps.runner.providers().find((p) => p.id === session.provider);
    const own = (provider?.models ?? []).map((m) => ({ provider: session.provider, model: m.id }));
    const list = [
      ...ordered.filter((t) => t.provider === session.provider),
      ...own,
      ...ordered.filter((t) => t.provider !== session.provider),
    ];
    return list.filter((t, i) => list.findIndex((x) => sameTarget(x, t)) === i);
  }

  /**
   * One failed turn's switch, bounded: when it takes too long (a hung readiness check, a stuck
   * runner request) the turn goes back to the automatic retry and the switch is abandoned, so
   * it neither continues the turn later nor holds the switches after it. The hold ends exactly
   * once: `takenOver` when the switch continued the turn, `release` otherwise.
   */
  private async run(sessionId: string, turnId: string, hit: LimitHit): Promise<void> {
    const state = { abandoned: false };
    let abandon = () => {};
    const timeout = new Promise<"timeout">((resolve) => {
      abandon = () => {
        state.abandoned = true;
        resolve("timeout");
      };
    });
    const timer = this.setTimer(abandon, this.switchTimeoutMs);
    // The timeout bounds a hung step while the server runs: it must not keep the process
    // alive on its own, and shutdown clears it (`dispose`).
    (timer as { unref?: () => void }).unref?.();
    this.switchTimeouts.set(timer, abandon);
    try {
      const outcome = await Promise.race([
        this.switch(sessionId, hit, () => !state.abandoned).then((taken): "taken" | "released" =>
          taken ? "taken" : "released",
        ),
        timeout,
      ]);
      if (outcome === "taken") {
        this.deps.continuations?.takenOver(sessionId, turnId);
        return;
      }
      if (outcome === "timeout") {
        this.deps.log?.(
          `provider switch: no answer for session ${sessionId} in time; the automatic retry takes the turn`,
        );
      }
      this.deps.continuations?.release(sessionId, turnId);
    } catch (error) {
      this.deps.continuations?.release(sessionId, turnId);
      this.deps.log?.(`provider switch: ${errorMessage(error)}`);
    } finally {
      this.switchTimeouts.delete(timer);
      this.clearTimer(timer);
    }
  }

  /** Move the session on, and say whether it continued the failed turn itself. */
  private async switch(sessionId: string, hit: LimitHit, alive: () => boolean): Promise<boolean> {
    const found = this.deps.repo.find(sessionId);
    const session = found?.session;
    if (!session || this.givenUp(sessionId, hit)) return false;
    const now = this.deps.now?.() ?? Date.now();
    const current: ModelTarget = { provider: session.provider, model: session.model };
    const earlier = found.startMeta?.fallback ?? null;
    const unavailable = hit.reason === "provider_unavailable";
    const fallback = afterLimit(
      earlier,
      current,
      unavailable ? new Date(now + UNAVAILABLE_SKIP_MS).toISOString() : hit.retryAt,
      now,
      unavailable ? "provider_unavailable" : "usage_limit",
    );
    this.noticeRemoved(session, hit.at);
    const providers = this.deps.runner.providers();
    const role = session.role !== "agent";
    const ready = await this.readyProviders();
    // The switch timed out while the readiness check hung: the automatic retry has the turn.
    if (!alive()) return false;
    const next = pickTarget({
      preferred: this.preferred(session),
      // An agent session stays on its provider: another one is a handoff, not a switch.
      providers: role ? providers : providers.filter((p) => p.id === session.provider),
      ready,
      limited: fallback.limited,
      now,
      readOnly: role,
      blockTrainingModels: this.blocksTraining(session),
      exclude: current,
    });
    // The readiness check awaited: the session may have been stopped since (or a message sent).
    if (this.givenUp(sessionId, hit)) return false;
    if (!next) {
      if (role && alive()) this.allLimited(session, current, fallback, hit);
      return false;
    }
    const effort = effortFor(
      providers.find((p) => p.id === next.provider),
      next.model,
      next.effort,
    );
    const first = hit.first;
    if (next.provider === session.provider) {
      if (!alive()) return false;
      await this.deps.sessions.update(session.id, { model: next.model, effort });
      // The timeout may have fired during the update: the model moved, but the message now
      // belongs to the automatic retry. A Stop or a new message in the meantime wins as well.
      if (!alive() || this.givenUp(sessionId, hit)) return false;
      this.deps.repo.setStartMeta(session.id, (meta) => ({
        ...(meta ?? EMPTY_META),
        fallback,
      }));
      const data: ProviderSwitchData = {
        reason: unavailable ? "provider_unavailable" : "usage_limit",
        from: current.provider,
        fromModel: current.model,
        to: next.provider,
        toModel: next.model,
        retryAt: hit.retryAt,
      };
      this.notice(sessionId, hit.at, data, this.text(data));
      if (first) this.deps.sessions.adoptQueued(sessionId, [first]);
      // An agent's failed turn carries on at once on the new model: the message the automatic
      // retry would send, instead of a wait for the old model's limit to reset.
      else if (!role)
        this.deps.sessions.adoptQueued(sessionId, [
          {
            input: { text: continueMessage(hit.error), attachments: [], from: "codeden" },
            from: "codeden",
          },
        ]);
      return true;
    }
    if (!alive()) return false;
    // The fallback retires the role session and sends the failed turn's message to the new
    // one: once the timeout (or a Stop, or a new message) released the turn, it must not.
    const canAct = () => alive() && !hit.cancelled;
    // Whether `first` is still on its way to the runner: that delivery already carries it, so
    // a refused fallback must not queue it again (the agent would get it twice). Read before
    // the call: `fallBack` refuses a delivering session, and the delivery may end while it
    // resolves.
    const delivering = this.deps.sessions.isDelivering(sessionId);
    const created = await this.deps.roles.fallBack(
      session,
      { provider: next.provider, model: next.model, effort, fallback, first },
      canAct,
    );
    if (!canAct()) return false;
    // The role could not be moved (another change of it is under way, or a turn runs again):
    // nothing was sent to a new session, so the failed turn's message goes back in this
    // session's queue, and the turn is released to the automatic retry instead of reported
    // as taken over.
    if (!created) {
      if (first && !delivering) this.deps.sessions.adoptQueued(sessionId, [first]);
      return false;
    }
    this.lastSent.delete(sessionId);
    return true;
  }

  /**
   * No model or provider can take over: tell the role when the earliest limit resets and try
   * its message again then. Without a known reset, nothing is retried (it would loop). An
   * unavailable endpoint has no reset to wait for: it is reported and the role stops there.
   */
  private allLimited(
    session: Session,
    current: ModelTarget,
    fallback: ReturnType<typeof afterLimit>,
    hit: LimitHit,
  ): void {
    const now = this.deps.now?.() ?? Date.now();
    const unavailable = hit.reason === "provider_unavailable";
    const at = unavailable ? null : earliestLimit(fallback.limited, now);
    const data: ProviderSwitchData = {
      reason: "no_fallback",
      from: current.provider,
      fromModel: current.model,
      to: null,
      toModel: null,
      // Only an armed wait is promised again in the notice.
      retryAt: at,
      ...(unavailable ? { cause: "provider_unavailable" as const } : {}),
    };
    this.notice(session.id, hit.at, data, this.text(data));
    const first = hit.first;
    this.cancelWaiting(session.id);
    if (!at) return;
    this.keepWait(session.id, first, at, fallback);
    const ms = Math.max(0, Date.parse(at) - now);
    const timer = this.armRetry(session.id, ms);
    // The state this wait acts on goes with it: the retry must pick from these limits, not
    // from an older saved one, and must keep home's reset time.
    this.waiting.set(session.id, { timer, first, at, fallback });
  }

  /** A limit reset: try the waiting message again, or wait for the next limit. */
  private async retry(sessionId: string): Promise<void> {
    const entry = this.waiting.get(sessionId);
    this.waiting.delete(sessionId);
    if (!entry) return;
    const found = this.deps.repo.find(sessionId);
    const session = found?.session;
    if (!session) {
      this.clearWait(sessionId);
      return;
    }
    if (this.ended(session)) {
      this.dropWait(session);
      return;
    }
    const now = this.deps.now?.() ?? Date.now();
    const fallback = entry.fallback;
    const limited = fallback.limited;
    const current: ModelTarget = { provider: session.provider, model: session.model };
    const providers = this.deps.runner.providers();
    const role = session.role !== "agent";
    const ready = await this.readyProviders();
    // A Stop or an archive may have come while the readiness check ran.
    const still = this.deps.repo.find(sessionId)?.session;
    if (!still) {
      this.clearWait(sessionId);
      return;
    }
    if (this.ended(still)) {
      this.dropWait(still);
      return;
    }
    const next = pickTarget({
      preferred: this.preferred(session),
      providers: role ? providers : providers.filter((p) => p.id === session.provider),
      ready,
      limited,
      now,
      readOnly: role,
      blockTrainingModels: this.blocksTraining(session),
      exclude: current,
    });
    if (!next) {
      // Still nothing: wait for the next limit to reset (then it waits for the role's next
      // message instead of asking in a loop).
      const at = earliestLimit(limited, now);
      if (!at) {
        // Nothing is limited any more, but nothing could take the turn either (the runner may
        // still be starting): the message goes back to the durable queue instead of being lost.
        if (entry.first) {
          this.deps.sessions.adoptQueued(sessionId, [entry.first]);
          this.clearWait(sessionId);
          return;
        }
        this.dropWait(still, "no model or provider was ready to take it");
        return;
      }
      const timer = this.armRetry(sessionId, Math.max(0, Date.parse(at) - now));
      this.waiting.set(sessionId, { ...entry, timer, at });
      this.keepWait(sessionId, entry.first, at, entry.fallback);
      return;
    }
    const effort = effortFor(
      providers.find((p) => p.id === next.provider),
      next.model,
      next.effort,
    );
    if (next.provider === session.provider) {
      await this.deps.sessions.update(session.id, { model: next.model, effort });
      // The target that just hit its limit stays on record (and home's reset time with it),
      // so a later switch can't move back onto it. Back on home's own target, the reset time
      // to go home for is cleared.
      const home =
        fallback.home === next.provider && (fallback.homeModel ?? null) === (next.model ?? null);
      this.deps.repo.setStartMeta(session.id, (meta) => ({
        ...(meta ?? EMPTY_META),
        fallback: home ? { ...fallback, until: null } : fallback,
      }));
      if (entry.first) this.deps.sessions.adoptQueued(sessionId, [entry.first]);
      this.clearWait(sessionId);
      return;
    }
    // The same state travels to the new session: home's reset time is kept, so the role goes
    // back there when it passes (a landing on home clears it in `RoleSessions.create`).
    const created = await this.deps.roles.fallBack(session, {
      provider: next.provider,
      model: next.model,
      effort,
      fallback,
      first: entry.first,
    });
    if (!created && entry.first) this.deps.sessions.adoptQueued(sessionId, [entry.first]);
    this.clearWait(sessionId);
  }

  /**
   * Arm the retry at a limit reset. A timer takes at most `MAX_TIMER_MS`: Node fires a longer
   * delay at once, which would retry the message immediately and arm the same wait again, in a
   * loop, until the limit passes. So a reset further out is waited for in steps, each for the
   * time left, and the retry runs only once the reset has passed.
   *
   * It runs outside the switch's work chain (whose catch covers only the switch itself), so its
   * failure is caught and logged here: an unhandled rejection would stop the server, and every
   * session with it.
   */
  private armRetry(sessionId: string, ms: number): ArmedRetry {
    const armed: ArmedRetry = { timer: undefined, cancelled: false };
    const at = (this.deps.now?.() ?? Date.now()) + ms;
    const arm = () => {
      if (armed.cancelled) return;
      const left = at - (this.deps.now?.() ?? Date.now());
      armed.timer = this.setTimer(
        () => {
          if (armed.cancelled) return;
          // The step is over but the reset is not: arm the rest instead of retrying early.
          if ((this.deps.now?.() ?? Date.now()) < at) {
            arm();
            return;
          }
          this.retry(sessionId).catch((error) => {
            this.deps.log?.(
              `provider switch: retrying session ${sessionId} failed: ${errorMessage(error)}`,
            );
          });
        },
        Math.max(0, Math.min(left, MAX_TIMER_MS)),
      );
    };
    arm();
    return armed;
  }

  private cancelRetry(armed: ArmedRetry): void {
    armed.cancelled = true;
    this.clearTimer(armed.timer);
  }

  private cancelWaiting(sessionId: string): void {
    const entry = this.waiting.get(sessionId);
    if (entry) {
      this.cancelRetry(entry.timer);
      this.waiting.delete(sessionId);
    }
    this.clearWait(sessionId);
  }

  /** Keep a wait with its session, so a restart arms it again (the timer lives in memory). */
  private keepWait(
    sessionId: string,
    first: Sent | undefined,
    at: string,
    fallback: RoleFallback,
  ): void {
    this.deps.repo.setStartMeta(sessionId, (meta) => ({
      ...(meta ?? EMPTY_META),
      limitWait: { first: first ?? null, at, fallback },
    }));
  }

  /** Forget a session's kept wait, if it has one. */
  private clearWait(sessionId: string): void {
    if (!this.deps.repo.find(sessionId)?.startMeta?.limitWait) return;
    this.deps.repo.setStartMeta(sessionId, (meta) => ({
      ...(meta ?? EMPTY_META),
      limitWait: null,
    }));
  }

  /** Whether a session is stopped or archived, so no turn runs on it any more. */
  private ended(session: Session): boolean {
    return !!session.archivedAt || session.status === "stopped";
  }

  /**
   * Drop a wait the session can no longer take, and say so: the owner was told the message
   * would be tried again, so losing it must not be silent.
   */
  private dropWait(session: Session, why?: string): void {
    this.clearWait(session.id);
    const reason =
      why ?? (session.archivedAt ? "the session was archived" : "the session was stopped");
    const now = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const who = project ? `${roleName("pm")} of ${project.name}` : roleName("orchestrator");
    this.deps.inbox.put({
      id: `inbox:limit-wait:${session.role === "pm" ? `pm:${session.projectId}` : "orchestrator"}`,
      kind: "message",
      status: "open",
      priority: "normal",
      notify: "failure",
      title: `${who}: a message waiting for a usage limit was not retried`,
      body: `The message to ${who} that waited for a usage limit to reset was not sent again: ${reason}. Send it again if you still need it.`,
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

  /** Keep a limit with its session until its own switch is done (later ones must not replace it). */
  private rememberHit(sessionId: string, hit: LimitHit): void {
    const hits = this.hits.get(sessionId);
    if (hits) hits.push(hit);
    else this.hits.set(sessionId, [hit]);
  }

  /** Forget one handled limit; a later failure of the same session keeps its own. */
  private forgetHit(sessionId: string, hit: LimitHit): void {
    const hits = this.hits.get(sessionId);
    if (!hits) return;
    const at = hits.indexOf(hit);
    if (at >= 0) hits.splice(at, 1);
    if (hits.length === 0) this.hits.delete(sessionId);
  }

  /** A Stop, an archive or a new message takes over the switches deciding the session's turns. */
  private cancelSwitch(sessionId: string): void {
    for (const hit of this.hits.get(sessionId) ?? []) hit.cancelled = true;
  }

  /**
   * Whether the switch for a hit was given up: cancelled by a Stop, an archive or a new message,
   * or the session is stopped or archived now (it may have changed during an await).
   */
  private givenUp(sessionId: string, hit: LimitHit): boolean {
    if (hit.cancelled) return true;
    const session = this.deps.repo.find(sessionId)?.session;
    return !session || !!session.archivedAt || session.status === "stopped";
  }

  /** Tell once about each configured model the provider no longer lists (free models come and go). */
  private noticeRemoved(session: Session, at: TurnRef): void {
    const providers = this.deps.runner.providers();
    for (const target of this.chain(session)) {
      const provider = providers.find((p) => p.id === target.provider);
      // A provider that lists no models yet (not detected) says nothing about one.
      if (!provider || provider.models.length === 0) continue;
      if (!target.model || findModel(provider, target.model)) continue;
      const key = `${session.id}:${targetKey(target)}`;
      if (this.noticedRemoved.has(key)) continue;
      this.noticedRemoved.add(key);
      const data: ProviderSwitchData = {
        reason: "model_removed",
        from: target.provider,
        fromModel: target.model,
        to: null,
        toModel: null,
        retryAt: null,
      };
      this.notice(session.id, at, data, this.text(data));
    }
  }

  private async readyProviders(): Promise<Set<string> | null> {
    try {
      return this.deps.ready ? new Set(await this.deps.ready()) : null;
    } catch (error) {
      this.deps.log?.(`provider switch: ${errorMessage(error)}`);
      return null;
    }
  }

  /**
   * A role's session was replaced (`RoleSessions.onMoved`): tell the user when it was a switch
   * at a usage limit, or the way back after its reset. A move by setting or a fresh start is the
   * user's own doing and needs no notice. A reset that changed only the model happens on the
   * same session (`from.id === to.id`). `cause` is why the role left home, for a move back.
   */
  moved(from: Session, to: Session, why: ReplaceReason, cause?: RoleFallbackCause): void {
    if (why !== "limit" && why !== "reset") return;
    if (sameTarget(from, to)) return;
    // The switch under way is the session's oldest pending limit (they run in arrival order).
    const hit = this.hits.get(from.id)?.[0];
    const data: ProviderSwitchData = {
      reason: why === "limit" ? (hit?.reason ?? "usage_limit") : "limit_reset",
      from: from.provider,
      fromModel: from.model,
      to: to.provider,
      toModel: to.model,
      retryAt: why === "limit" ? (hit?.retryAt ?? null) : null,
      // A move back says why the role had left: a reset time is only known for a limit.
      ...(why === "reset" && cause === "provider_unavailable"
        ? { cause: "provider_unavailable" as const }
        : {}),
    };
    const fallback = this.deps.repo.find(from.id)?.startMeta?.fallback;
    const home = fallback
      ? { provider: fallback.home, model: fallback.homeModel ?? null }
      : undefined;
    const message = this.text(data, home);
    // In the chat that hit the limit (now archived, or the same one for a model reset), and in
    // the new one once its turn starts.
    if (why === "limit" && hit) this.notice(from.id, hit.at, data, message);
    this.pending.set(to.id, { data, message });
    this.deps.inbox.put(this.inboxItem(to, message));
  }

  /**
   * A role session that could not start (it never ran a turn and failed; `RoleSessions` finds
   * it on the role's next use): move it to another ready provider or model the way a limit
   * moves it, and when nothing can take it, put one inbox item per failing provider saying
   * what to fix. Returns the new session, or undefined when the role stays where it is. Never
   * throws: a wake or a message after it must still go through.
   */
  async startFailed(session: Session): Promise<Session | undefined> {
    try {
      return await this.moveFailedStart(session);
    } catch (error) {
      this.deps.log?.(
        `provider switch: could not move the failed start of ${session.id}: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private async moveFailedStart(session: Session): Promise<Session | undefined> {
    const now = this.deps.now?.() ?? Date.now();
    const current: ModelTarget = { provider: session.provider, model: session.model };
    const earlier = this.deps.repo.find(session.id)?.startMeta?.fallback ?? null;
    // The provider that could not start it is skipped as one at its limit would be, so the
    // next use doesn't land on it again.
    const fallback = afterLimit(earlier, current, null, now);
    const providers = this.deps.runner.providers();
    const ready = await this.readyProviders();
    const preferred = this.preferred(session);
    const pick = (only: string | undefined) =>
      pickTarget({
        preferred: preferred.filter((t) =>
          only ? t.provider === only : t.provider !== session.provider,
        ),
        providers: only
          ? providers.filter((p) => p.id === only)
          : providers.filter((p) => p.id !== session.provider),
        ready,
        limited: fallback.limited,
        now,
        readOnly: true,
        blockTrainingModels: this.blocksTraining(session),
        exclude: current,
      });
    // Another provider first (a start failure is the provider's), then another model of the
    // same one, which keeps the session's history.
    const next = pick(undefined) ?? pick(session.provider);
    if (!next) {
      this.startNotice(session, providers);
      return undefined;
    }
    // It can run again: a later failure on that provider is news again.
    this.noticedStarts.delete(startNoticeId(session));
    const effort = effortFor(
      providers.find((p) => p.id === next.provider),
      next.model,
      next.effort,
    );
    if (next.provider !== session.provider) {
      return this.deps.roles.fallBack(
        session,
        { provider: next.provider, model: next.model, effort, fallback },
        () => true,
        "failed",
      );
    }
    await this.deps.sessions.update(session.id, { model: next.model, effort });
    this.deps.repo.setStartMeta(session.id, (meta) => ({ ...(meta ?? EMPTY_META), fallback }));
    return this.deps.repo.find(session.id)?.session;
  }

  /**
   * Nothing can start the role: one item per failing provider, naming it and what fixes it
   * (detection's own line: sign in, update the CLI, turn it on). It is not raised again while
   * the same item waits in the inbox, nor on every wake.
   */
  private startNotice(session: Session, providers: readonly ProviderInfo[]): void {
    const id = startNoticeId(session);
    if (this.deps.inbox.find?.(id)?.status === "open") return;
    if (this.noticedStarts.has(id)) return;
    this.noticedStarts.add(id);
    const name = providers.find((p) => p.id === session.provider)?.displayName ?? session.provider;
    const fix =
      this.deps.providerMessage?.(session.provider) ??
      session.startError?.message ??
      `Check ${name} in Settings → Providers: sign in, update its CLI, or turn it on.`;
    const remedy = /[.!?]$/.test(fix.trim()) ? fix.trim() : `${fix.trim()}.`;
    const project = session.projectId ? this.deps.projects.get(session.projectId) : null;
    const who = project ? `${roleName("pm")} of ${project.name}` : roleName("orchestrator");
    const now = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    this.deps.inbox.put({
      id,
      kind: "message",
      status: "open",
      priority: "high",
      notify: "failure",
      title: `${who} could not start on ${name}`,
      body: `${who} could not start on ${name}, and no other provider is ready to take over. What to fix: ${remedy} Or choose another provider for it in Settings → Providers → Defaults per role.`,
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

  private text(data: ProviderSwitchData, home?: ModelTarget): string {
    const providers = this.deps.runner.providers();
    const names = {
      from: targetName(providers, { provider: data.from, model: data.fromModel ?? null }),
      to: data.to ? targetName(providers, { provider: data.to, model: data.toModel ?? null }) : "",
      home: home ? targetName(providers, home) : undefined,
    };
    return switchText(data, names, this.deps.timezone());
  }

  private inboxItem(to: Session, message: string): InboxItem {
    const now = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    const project = to.projectId ? this.deps.projects.get(to.projectId) : null;
    const who = project ? `${roleName("pm")} of ${project.name}` : roleName("orchestrator");
    return {
      id: switchInboxId(to.role, to.projectId),
      kind: "message",
      status: "open",
      priority: "normal",
      notify: "failure",
      title: `${who} now runs on ${targetName(this.deps.runner.providers(), to)}`,
      body: message,
      projectId: to.projectId,
      sessionId: to.id,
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
    };
  }

  private notice(sessionId: string, at: TurnRef, data: ProviderSwitchData, message: string): void {
    this.deps.store.append([
      agentEventToNewEvent(sessionId, {
        type: "item.completed",
        threadId: at.threadId,
        turnId: at.turnId,
        item: {
          id: `provider-switch-${at.turnId}`,
          kind: "notice",
          status: "completed",
          level: data.reason === "no_fallback" ? "warning" : "info",
          code: PROVIDER_SWITCH_CODE,
          message,
          data,
        },
      }),
    ]);
  }
}
