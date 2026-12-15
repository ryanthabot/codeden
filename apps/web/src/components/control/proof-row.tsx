import type {
  ControlLiveState,
  ControlProof,
  ControlProofCheck,
  ControlProofCheckState,
} from "@codeden/contracts";
import { Check, CircleDashed, Clock, X } from "lucide-react";
import { StatusDot } from "@/components/common/status-dot";
import { ago, type Tone } from "@/lib/format";
import { platform } from "@/lib/platform";
import { cn } from "@/lib/utils";

/**
 * The proof of one finished item: merged and live side by side (never one word for both), the
 * checks that ran and how they ended, links to the evidence that exists, and an explicit list of
 * what was not checked. Blank is never read as passed.
 */

const LIVE: Record<ControlLiveState, { label: string; tone: Tone; help: string }> = {
  live: {
    label: "Live",
    tone: "done",
    help: "Merged, and CI on the default branch passed after it.",
  },
  not_yet: {
    label: "Merged · CI running",
    tone: "running",
    help: "Merged, but CI on the default branch is still running: not live yet.",
  },
  not_live: {
    label: "Merged · not live",
    tone: "failed",
    help: "Merged, but CI on the default branch failed after it, or it was reverted.",
  },
  not_checked: {
    label: "Merged · live not checked",
    tone: "waiting",
    help: "Merged, but nothing checked CI on the default branch after it: unknown, not passed.",
  },
};

/** "Live" only when it is; otherwise the merged state with the live state that is known. */
export function LiveBadge({ proof }: { proof: ControlProof }) {
  const state = LIVE[proof.live];
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-1.5 text-3xs text-muted-foreground"
      title={`${state.help} ${proof.liveDetail}`}
      data-testid="control-live-badge"
      data-live={proof.live}
    >
      <StatusDot tone={state.tone} className="size-1.5 [&>span]:size-1.5" />
      {state.label}
    </span>
  );
}

const CHECK_ICON: Record<ControlProofCheckState, typeof Check> = {
  pass: Check,
  fail: X,
  pending: Clock,
  skipped: CircleDashed,
};

const CHECK_TONE: Record<ControlProofCheckState, string> = {
  pass: "text-status-done",
  fail: "text-status-failed",
  pending: "text-status-running",
  skipped: "text-status-waiting",
};

function CheckChip({ check }: { check: ControlProofCheck }) {
  const Icon = CHECK_ICON[check.state];
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-0.5", CHECK_TONE[check.state])}
      title={`${check.label}: ${check.state}${check.detail ? ` - ${check.detail}` : ""}`}
    >
      <Icon className="size-2.5 shrink-0" aria-hidden />
      <span className="max-w-28 truncate">{check.label}</span>
    </span>
  );
}

/** The check counts, each check, the evidence links and the not-checked line. */
export function ProofLine({ proof }: { proof: ControlProof }) {
  const counts: Record<ControlProofCheckState, number> = {
    pass: 0,
    fail: 0,
    pending: 0,
    skipped: 0,
  };
  for (const check of proof.checks) counts[check.state]++;
  const counted = [
    counts.pass ? `${counts.pass} passed` : null,
    counts.fail ? `${counts.fail} failed` : null,
    counts.pending ? `${counts.pending} running` : null,
    counts.skipped ? `${counts.skipped} skipped` : null,
  ].filter(Boolean);
  const shown = proof.checks.slice(0, 6);
  return (
    <div className="space-y-0.5 text-3xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="shrink-0">
          {proof.merged
            ? `Merged${proof.mergedAt ? ` ${ago(proof.mergedAt)}` : ""}${proof.mergeSha ? ` as ${proof.mergeSha.slice(0, 7)}` : ""}`
            : "Not merged"}
        </span>
        <span aria-hidden>·</span>
        <span>{proof.checks.length === 0 ? "No checks recorded" : counted.join(" · ")}</span>
        {shown.map((check) => (
          <CheckChip key={check.name} check={check} />
        ))}
        {proof.checks.length > shown.length && <span>+{proof.checks.length - shown.length}</span>}
      </div>
      {proof.evidence.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>Evidence:</span>
          {proof.evidence.map((evidence) => (
            <button
              key={`${evidence.kind}:${evidence.url}`}
              type="button"
              className="text-primary hover:underline"
              onClick={() => platform.openExternal(evidence.url)}
            >
              {evidence.label}
            </button>
          ))}
        </div>
      )}
      <p data-testid="proof-not-checked">
        <span className="text-status-waiting">Not checked:</span>{" "}
        {proof.notChecked.length > 0
          ? proof.notChecked.join(" · ")
          : "nothing - every check above ran"}
      </p>
    </div>
  );
}
