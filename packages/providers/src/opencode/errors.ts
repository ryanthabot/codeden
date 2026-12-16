import type { ErrorKind } from "@codeden/contracts";
import { OpenCodeHttpError } from "./client";
import type { OcError } from "./protocol";

const CONTEXT = /context (window|length)|too long|maximum context|prompt is too long|token limit/i;
const QUOTA = /quota|usage limit|insufficient|billing|credit|exceeded your/i;
const TRANSIENT =
  /overload|unavailable|timeout|timed out|econnreset|connection|network|socket|stream|temporar/i;
/**
 * OpenCode's shared SQLite database refused a statement because another server was writing
 * (`SQLITE_BUSY`/`SQLITE_LOCKED`, a migration lock, or a disk that filled up). The session is
 * fine: the same statement works once the other writer is done, so the turn is retried.
 */
const STORAGE_BUSY =
  /storage is in use by another process|database (?:is )?locked|sqlite_(?:busy|locked)/i;
/**
 * OpenCode wraps every SQL failure in "Failed to execute statement", including permanent ones
 * (a constraint violation, a missing table), so that text alone is not a reason to retry: the
 * statement only failed because of the database's state when it also says why (issue #72).
 */
const STATEMENT_FAILED = /failed to execute statement/i;
const STORAGE_BUSY_DETAIL = /\b(?:busy|locked|full)\b|in use/i;

/** Whether the text describes a database that was busy, locked or full (issues #10, #72). */
function storageBusyText(text: string): boolean {
  return STORAGE_BUSY.test(text) || (STATEMENT_FAILED.test(text) && STORAGE_BUSY_DETAIL.test(text));
}

/**
 * Whether OpenCode's shared SQLite database refused a statement because another server was
 * writing to it (or a disk filled up): the same statement works once that writer is done. Reads
 * the HTTP error's message and body, so a bare `HTTP 500` with the reason only in the body is
 * still recognised.
 */
export function isStorageBusy(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const body = error instanceof OpenCodeHttpError ? error.body : undefined;
  const detail =
    typeof body === "string"
      ? body
      : body &&
          typeof body === "object" &&
          typeof (body as { message?: unknown }).message === "string"
        ? (body as { message: string }).message
        : "";
  return storageBusyText(`${error.message} ${detail}`);
}

/** The provider's endpoint is down, not merely busy: another model may still answer. */
const ENDPOINT_UNAVAILABLE =
  /endpoint is unavailable|upstream request failed|provider (?:is )?unavailable|service unavailable/i;
/** OpenCode's error type when it has no usable model for the session. */
const NO_ROUTE = "provider.no-route";
/** OpenCode's plain "the session's folder doesn't list this model" message. */
const MODEL_UNAVAILABLE = /^Model unavailable: \S+$/;
/** An HTTP status OpenCode gave only in the message: "Request failed: 401", "HTTP 403". */
const STATUS_IN_MESSAGE = /\b(?:request failed|status(?: code)?|http)\W{0,3}([1-5]\d\d)\b/i;

/** Whether an OpenCode error means the provider's endpoint is unavailable (502/503/504, or it said so). */
export function endpointUnavailable(error: OcError | undefined): boolean {
  if (!error) return false;
  const status = error.status ?? Number(STATUS_IN_MESSAGE.exec(error.message)?.[1] ?? 0);
  if (status === 502 || status === 503 || status === 504) return true;
  return ENDPOINT_UNAVAILABLE.test(`${error.type} ${error.message}`);
}

/**
 * Classify a failed OpenCode turn (§7.3 `ErrorInfo.kind`) from its structured error: the HTTP
 * status of the model call when there was one (in its own field, or only in the message), its
 * type and its message. `retryAt` is set for a usage limit when OpenCode said how long to wait.
 */
export function classifyOpenCodeError(
  error: OcError | undefined,
  now = Date.now(),
): { kind: ErrorKind; retryAt?: string } {
  if (!error) return { kind: "fatal" };
  // A model, variant or provider OpenCode can't use ("Model unavailable: x/y"): config, not load.
  if (error.type === NO_ROUTE) return { kind: "fatal" };
  const status = error.status ?? Number(STATUS_IN_MESSAGE.exec(error.message)?.[1] ?? 0);
  const text = `${error.type} ${error.message}`;
  if (status === 401 || status === 403 || /\bauth|unauthori[sz]ed|api key|credential/i.test(text)) {
    return { kind: "auth" };
  }
  if (CONTEXT.test(text)) return { kind: "context_full" };
  // Temporary trouble in the shared database, not the session (issue #10).
  if (storageBusyText(text)) return { kind: "transient" };
  const retryAt =
    typeof error.retryAfterMs === "number" && error.retryAfterMs > 0
      ? new Date(now + error.retryAfterMs).toISOString()
      : undefined;
  if (status === 429 && QUOTA.test(text)) {
    return { kind: "usage_limit", ...(retryAt ? { retryAt } : {}) };
  }
  if (endpointUnavailable(error)) return { kind: "provider_unavailable" };
  if (status === 429 || status >= 500 || TRANSIENT.test(text)) return { kind: "transient" };
  return { kind: "fatal" };
}

/** How a CodeDen turn on OpenCode ended. */
export type TurnOutcome =
  | { type: "completed" }
  | { type: "interrupted"; reason?: "user" | "provider" | "runner_restart" }
  | {
      type: "failed";
      message: string;
      code?: string;
      detail?: string;
      kind?: ErrorKind;
      retryAt?: string;
    };

/**
 * An OpenCode error as a failed turn outcome. "Model unavailable" says where the model's
 * provider must be set: the session sees the user's global config and the project's own (#643).
 */
export function failure(error: OcError | undefined): TurnOutcome {
  const { kind, retryAt } = classifyOpenCodeError(error);
  const message = error?.message || "OpenCode turn failed";
  return {
    type: "failed",
    code: error?.type ? `opencode_${error.type.replace(/[^a-z0-9]+/gi, "_")}` : "turn_failed",
    message:
      error?.type === NO_ROUTE && MODEL_UNAVAILABLE.test(message)
        ? `${message}. OpenCode doesn't list it for this session: set its provider in your global OpenCode config or in the project's opencode.json (a file that isn't valid JSON is left out), then use Refresh models in the model picker`
        : message,
    kind,
    ...(retryAt ? { retryAt } : {}),
  };
}
