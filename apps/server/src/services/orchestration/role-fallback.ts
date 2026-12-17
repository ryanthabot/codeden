import type {
  ProviderInfo,
  ProviderSwitchData,
  QueueSender,
  ReasoningEffort,
  UserInput,
} from "@codeden/contracts";
import { localDateTime } from "../automations/cron";
import { findModel } from "../providers/model-choice";
import { modelTrainingOf } from "../providers/model-data-policy";
import { autoOrder } from "../sessions/provider-order";

/**
 * A role on a fallback provider or model (§8.1, `settings.providers.autoSwitchOnLimit`): the
 * orchestrator or a PM whose own hit its usage limit runs on another one until the limit resets.
 * Kept with the fallback session's start metadata (`StoredStartMeta.fallback`), so a restart
 * keeps it.
 */
export interface RoleFallback {
  /** The provider the role ran on when it first hit a limit: where it goes back to. */
  home: string;
  /** The model it ran there; null or absent: that provider's default. */
  homeModel?: string | null;
  /**
   * When the role may go back to `home`: the reset of the limit that moved it away, the end of
   * an unavailable endpoint's skip (`cause`), or a probe after a failed start (the provider
   * may be fixed in a minute). Null: no time known, so the role stays on the fallback until
   * its provider setting is changed.
   */
  until: string | null;
  /**
   * Targets that hit their limit since the role left `home`, with the time each is skipped
   * until, so a second limit never moves the role onto one still at its own. Keyed by
   * `targetKey` (a bare provider id covers all of its models: an older fallback, or a
   * provider-wide limit).
   */
  limited: Record<string, string>;
  /**
   * Why the role left `home`: its usage limit, or an endpoint that was unavailable. Absent: a
   * usage limit (metadata from before this was recorded). It follows `until`, so the move-back
   * notice says what actually happened.
   */
  cause?: RoleFallbackCause;
}

/**
 * A role's failed turn message waiting for every model's limit to reset (`RoleLimitSwitch`),
 * kept with its session's start metadata: the timer lives in memory, but a restart reads this
 * and tries the message again instead of dropping it.
 */
export interface LimitWait {
  /** The message to send again; null: there was none to keep. */
  first: { input: UserInput; from: QueueSender } | null;
  /** When the earliest limit resets. */
  at: string;
  /**
   * The fallback state the wait acts on: the limits it saw and home's reset time. Absent only
   * in a wait kept by an earlier build; the session's saved fallback is used then.
   */
  fallback?: RoleFallback;
}

/** Why a role left its home target: a usage limit, or an endpoint that was unavailable. */
export type RoleFallbackCause = "usage_limit" | "provider_unavailable";

/** A provider and model a role can run on. `model` null: the provider's default model. */
export interface ModelTarget {
  provider: string;
  model: string | null;
  effort?: ReasoningEffort | null;
}

/** How long after a usage limit resets the role goes back (as agent sessions' retries wait). */
export const LIMIT_RESET_MARGIN_MS = 60_000;
/** A limit without a reset time keeps its provider out of the fallbacks for this long. */
const UNKNOWN_RESET_MS = 60 * 60_000;
/**
 * How long a role stays on a fallback after its home provider failed to start it, before
 * trying home again on its next use. A failed start is no usage limit (the provider may work
 * again in a minute), but it is not tried on every use either: the same half hour the factory
 * gives a provider that failed to start.
 */
export const FAILED_START_RETRY_MS = 30 * 60_000;

/**
 * The key a target is tracked by: provider and model together, so `opencode/x` and
 * `opencode-go/x` count apart on the one provider `opencode`.
 */
export function targetKey(target: Pick<ModelTarget, "provider" | "model">): string {
  return target.model ? `${target.provider}::${target.model}` : target.provider;
}

/** Whether two targets are the same provider and model. */
export function sameTarget(
  a: Pick<ModelTarget, "provider" | "model">,
  b: Pick<ModelTarget, "provider" | "model">,
): boolean {
  return a.provider === b.provider && (a.model ?? null) === (b.model ?? null);
}

/**
 * When a limit that covers `target` is over, or null when none does. A limit recorded for a
 * provider alone covers every one of its models.
 */
export function limitedUntil(
  limited: Record<string, string>,
  target: Pick<ModelTarget, "provider" | "model">,
  now: number,
): string | null {
  let latest: string | null = null;
  for (const key of [targetKey(target), target.provider]) {
    const until = limited[key];
    if (!until || Date.parse(until) <= now) continue;
    if (!latest || Date.parse(until) > Date.parse(latest)) latest = until;
  }
  return latest;
}

/**
 * Whether the time that moved the role onto its fallback is over (the limit that moved it away
 * has reset, or an unavailable endpoint's skip passed), so its next turn goes back.
 */
export function limitReset(fallback: RoleFallback, now: number): boolean {
  if (!fallback.until) return false;
  const at = Date.parse(fallback.until);
  return Number.isFinite(at) && at + LIMIT_RESET_MARGIN_MS <= now;
}

/**
 * The fallback state after `target` hit its limit (until `retryAt`, when it said), given the
 * state of the session it happened on (null when that one ran on the role's own target). The
 * target that just failed is always skipped for a while, also when the reset time it gave has
 * already passed (a stale one), so the role never "falls back" onto the target at its limit.
 * `cause` is why it failed: a usage limit (the default), or an unavailable endpoint, whose
 * `retryAt` is the end of its skip rather than a reset time.
 */
export function afterLimit(
  earlier: RoleFallback | null,
  target: ModelTarget,
  retryAt: string | null,
  now: number,
  cause: RoleFallbackCause = "usage_limit",
): RoleFallback {
  const known = retryAt && Number.isFinite(Date.parse(retryAt)) ? retryAt : null;
  const limited: Record<string, string> = {};
  for (const [key, until] of Object.entries(earlier?.limited ?? {})) {
    if (Date.parse(until) > now) limited[key] = until;
  }
  const ahead = known && Date.parse(known) > now ? known : null;
  limited[targetKey(target)] = ahead ?? new Date(now + UNKNOWN_RESET_MS).toISOString();
  return {
    home: earlier?.home ?? target.provider,
    homeModel: earlier ? (earlier.homeModel ?? null) : target.model,
    until: earlier ? earlier.until : known,
    limited,
    // The cause of the time in `until`: the first hit's, kept while it decides the move back.
    cause: earlier ? (earlier.cause ?? "usage_limit") : cause,
  };
}

/** A target's name for people: "OpenCode · SWE-1.6", or the provider's when no model is set. */
export function targetName(
  providers: readonly ProviderInfo[],
  target: Pick<ModelTarget, "provider" | "model">,
): string {
  const provider = providers.find((p) => p.id === target.provider);
  const name = provider?.displayName ?? target.provider;
  if (!target.model) return name;
  const model = findModel(provider, target.model);
  return `${name} · ${model?.label ?? target.model}`;
}

/**
 * The next target a role can move to, or null when none can take over. In order: `preferred`
 * (the role's ordered models, from after the one that failed), then every model of every other
 * provider the runner loaded, in the order Auto tries them (each provider's default model
 * first). Only a target whose provider is loaded, can run read-only when asked (`readOnly`: the
 * roles never write), is ready (installed and signed in) and isn't at a limit of its own. A
 * model the provider no longer lists is skipped. Never decided by a provider's id. Pure.
 */
export function pickTarget(opts: {
  preferred: readonly ModelTarget[];
  /** The providers the home runner loaded. */
  providers: readonly ProviderInfo[];
  /** Ids of the providers that can run new work now; null: not known, so every loaded one. */
  ready: ReadonlySet<string> | null;
  limited: Record<string, string>;
  now: number;
  readOnly?: boolean;
  /**
   * The session's project blocks models that may train (#10): such a target is never picked,
   * and when none else is left the caller waits (the existing no-fallback path).
   */
  blockTrainingModels?: boolean;
  /** The target that just failed: never picked in this round. */
  exclude?: ModelTarget | null;
}): ModelTarget | null {
  const loaded = new Map(opts.providers.map((p) => [p.id, p]));
  const usable = (target: ModelTarget): ModelTarget | null => {
    const provider = loaded.get(target.provider);
    if (!provider) return null;
    if (opts.readOnly && provider.capabilities.readOnly !== true) return null;
    if (opts.blockTrainingModels && modelTrainingOf(provider, target.model) === "may-train")
      return null;
    if (opts.ready && !opts.ready.has(target.provider)) return null;
    if (limitedUntil(opts.limited, target, opts.now)) return null;
    if (opts.exclude && sameTarget(opts.exclude, target)) return null;
    // A named model the provider doesn't list (it was removed) is skipped; a provider that
    // lists none yet (not detected) lets the name through.
    if (target.model && provider.models.length > 0 && !findModel(provider, target.model))
      return null;
    return { provider: target.provider, model: target.model, effort: target.effort ?? null };
  };
  for (const target of opts.preferred) {
    const found = usable(target);
    if (found) return found;
  }
  for (const id of autoOrder([...loaded.keys()])) {
    const provider = loaded.get(id) as ProviderInfo;
    const models: (string | null)[] =
      provider.models.length > 0
        ? [
            ...provider.models.filter((m) => m.isDefault).map((m) => m.id),
            ...provider.models.filter((m) => !m.isDefault).map((m) => m.id),
          ]
        : [null];
    for (const model of models) {
      const found = usable({ provider: id, model });
      if (found) return found;
    }
  }
  return null;
}

/** The earliest reset among the limited targets still ahead (null: none known). */
export function earliestLimit(limited: Record<string, string>, now: number): string | null {
  const times = Object.values(limited)
    .map((until) => Date.parse(until))
    .filter((at) => Number.isFinite(at) && at > now)
    .sort((a, b) => a - b);
  return times[0] !== undefined ? new Date(times[0]).toISOString() : null;
}

/** "Orchestrator" or "PM", to start a sentence about the role. */
export const roleName = (role: "orchestrator" | "pm") => (role === "pm" ? "PM" : "Orchestrator");

/**
 * The line shown in the role's chat and the inbox. `names` are the targets' names for people
 * (`from`, `to` and, for a reset, the target whose limit reset).
 */
export function switchText(
  data: ProviderSwitchData,
  names: { from: string; to: string; home?: string },
  tz: string,
): string {
  const until = data.retryAt ? ` (until ${localDateTime(new Date(data.retryAt), tz)})` : "";
  switch (data.reason) {
    case "usage_limit":
      return `Switched from ${names.from} to ${names.to}: ${names.from} hit its usage limit${until}.`;
    case "provider_unavailable":
      return `Switched from ${names.from} to ${names.to}: ${names.from}'s endpoint is unavailable.`;
    case "limit_reset":
      return data.cause === "provider_unavailable"
        ? `Switched back from ${names.from} to ${names.to}: ${names.home ?? names.to}'s endpoint is available again.`
        : `Switched back from ${names.from} to ${names.to}: ${names.home ?? names.to}'s usage limit has reset.`;
    case "no_fallback":
      if (data.cause === "provider_unavailable")
        return `${names.from}'s endpoint is unavailable and no other model or provider is ready to take over, so nothing was switched. Send your message again once it is back, or choose another model in Settings → Providers.`;
      return `${names.from} hit its usage limit${until} and no other model or provider is ready to take over, so nothing was switched.${data.retryAt ? " Your message is queued and will be tried again once the limit resets." : ""} Sign in to another provider (Settings → Providers), or send your message again once the limit has reset.`;
    case "model_removed":
      return `${names.from} is no longer offered by its provider, so it was skipped.`;
  }
}
