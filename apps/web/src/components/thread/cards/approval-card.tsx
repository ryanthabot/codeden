import type { ApprovalDecision, ItemOf } from "@codeden/contracts";
import { useMutation } from "@tanstack/react-query";
import { Check, ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { cn } from "@/lib/utils";
import { PlanApprovalCard } from "./plan-approval-card";

const actionLabel: Record<ItemOf<"approval_request">["action"], string> = {
  command: "Command",
  file_change: "File change",
  outside_worktree: "Outside the worktree",
  network: "Network access",
  git_destructive: "Destructive git",
  secrets: "Secrets access",
  tool: "Tool",
  plan: "Plan",
  other: "Action",
};

const decisionLabel: Record<ApprovalDecision, string> = {
  allow_once: "Approved once",
  allow_session: "Always allowed this session",
  deny: "Denied",
};

/** What approving the request does, in one plain line. */
const happens: Record<ItemOf<"approval_request">["action"], string> = {
  command: "The command runs with your permissions.",
  file_change: "The files it names are created or changed.",
  outside_worktree: "It reads or changes something outside your worktree.",
  network: "It contacts the address and may download or send data.",
  git_destructive: "Git history or refs change (a force push, a branch delete).",
  secrets: "A credentials file is read and its contents reach the agent.",
  tool: "The tool runs with the arguments shown.",
  plan: "The agent stops planning and starts implementing.",
  other: "The action shown runs.",
};

/** Whether the request can be taken back, in one plain line. */
const undo: Record<ItemOf<"approval_request">["action"], string> = {
  command: "Not always: whatever it deletes or overwrites is gone.",
  file_change:
    "Usually: edits in a git worktree can be reverted; files outside one may not be tracked.",
  outside_worktree: "Not always: changes outside the worktree aren't tracked by git.",
  network: "Not always: a download can be deleted, but what was sent can't be recalled.",
  git_destructive: "Not always: a force push or branch delete can drop commits.",
  secrets: "No: a secret that was read can't be unread. Rotate it if it leaked.",
  tool: "Not always: it depends on what the tool does.",
  plan: "Yes: you can keep planning instead, with a note.",
  other: "Not always.",
};

/**
 * An approval the agent is waiting on (§11.2), answerable inline. Plan approvals (plan mode)
 * get their own card; `plan` is the plan they approve, for views without the plan card.
 */
export function ApprovalCard({
  item,
  sessionId,
  compact = false,
  plan,
}: {
  item: ItemOf<"approval_request">;
  sessionId: string;
  compact?: boolean;
  plan?: string;
}) {
  if (item.action === "plan") {
    return <PlanApprovalCard item={item} sessionId={sessionId} compact={compact} plan={plan} />;
  }
  return <ActionApprovalCard item={item} sessionId={sessionId} compact={compact} />;
}

function ActionApprovalCard({
  item,
  sessionId,
  compact,
}: {
  item: ItemOf<"approval_request">;
  sessionId: string;
  compact: boolean;
}) {
  const client = useClient();
  const pending = item.status === "in_progress";
  const decide = useMutation({
    mutationFn: (decision: ApprovalDecision) =>
      client.respond(sessionId, item.requestId, { kind: "approval", decision }),
    onError: (e) => toast.error("Couldn't send the decision", { description: e.message }),
  });

  if (!pending) {
    const denied = item.decision === "deny" || item.status === "declined";
    const Icon = denied ? ShieldX : ShieldCheck;
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-card/50 px-3 py-2 text-[13px] text-muted-foreground">
        <Icon
          className={cn("size-4 shrink-0", denied ? "text-status-failed" : "text-status-done")}
        />
        <span className="min-w-0 truncate">{item.title}</span>
        <span className="ml-auto shrink-0 text-2xs">
          {item.decision ? decisionLabel[item.decision] : "Cancelled"}
          {item.decidedBy && item.decidedBy !== "user" ? ` by ${item.decidedBy}` : ""}
        </span>
      </div>
    );
  }

  const busy = decide.isPending || decide.isSuccess;
  const args = toolArguments(item);
  return (
    <div className="overflow-hidden rounded-2xl border border-status-waiting/35 bg-card bg-linear-to-br from-status-waiting/[0.07] to-transparent shadow-sm animate-rise">
      <div className="flex items-center flex-wrap gap-2 px-4 pt-4 sm:px-5">
        <ShieldAlert className="size-4 text-status-waiting" />
        <span className="text-xs font-semibold text-status-waiting">Approval needed</span>
        <span className="ml-auto rounded-full border border-status-waiting/25 px-2 py-px text-3xs text-status-waiting/90">
          {actionLabel[item.action]}
        </span>
      </div>
      <div className="space-y-3 p-4 pt-2 wrap-anywhere sm:px-5 sm:pb-5">
        <p className="text-base font-semibold tracking-tight">{item.title}</p>
        <dl className="space-y-1.5 rounded-lg border border-border/70 bg-surface/50 px-3 py-2 text-[12px] leading-relaxed">
          <div>
            <dt className="inline font-medium text-foreground/80">What happens: </dt>
            <dd className="inline text-muted-foreground">{happens[item.action]}</dd>
          </div>
          <div>
            <dt className="inline font-medium text-foreground/80">What could go wrong: </dt>
            <dd className="inline text-muted-foreground">
              {item.reason ?? "It depends on what the action does."}
            </dd>
          </div>
          <div>
            <dt className="inline font-medium text-foreground/80">Can it be undone: </dt>
            <dd className="inline text-muted-foreground">{undo[item.action]}</dd>
          </div>
        </dl>
        {item.command && (
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[12px] text-foreground/90 scroll-thin">
            <span className="text-primary/80 select-none">$ </span>
            {item.command}
          </pre>
        )}
        {item.paths && item.paths.length > 0 && (
          <div className="font-mono text-2xs text-muted-foreground">{item.paths.join(" · ")}</div>
        )}
        {item.url && (
          // Only web links reach a card (the contract checks); the user opens it themselves.
          <a
            href={item.url}
            target="_blank"
            rel="noopener noreferrer"
            className="block truncate font-mono text-[12px] text-primary underline-offset-2 hover:underline"
          >
            {item.url}
          </a>
        )}
        {!compact && args && (
          <pre className="max-h-40 overflow-auto rounded-lg border border-border bg-surface px-3 py-2 font-mono text-[12px] text-foreground/90 scroll-thin">
            {args}
          </pre>
        )}
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {item.options.includes("allow_once") && (
            <Button size="default" disabled={busy} onClick={() => decide.mutate("allow_once")}>
              <Check /> Approve once
            </Button>
          )}
          {item.options.includes("deny") && (
            <Button
              size="default"
              variant="outline"
              disabled={busy}
              className="hover:text-status-failed"
              onClick={() => decide.mutate("deny")}
            >
              Deny
            </Button>
          )}
          {item.options.includes("allow_session") && (
            <Button
              size="default"
              variant="ghost"
              disabled={busy}
              onClick={() => decide.mutate("allow_session")}
            >
              Always allow this session
            </Button>
          )}
          {!compact && item.cwd && (
            <span className="ml-auto truncate font-mono text-3xs text-muted-foreground/70">
              {item.cwd}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/** The arguments of a tool approval (an MCP tool, say), when it has any. */
function toolArguments(item: ItemOf<"approval_request">): string | undefined {
  const input = item.toolInput;
  if (item.action !== "tool" || input === undefined || input === null) return undefined;
  if (typeof input === "object" && Object.keys(input).length === 0) return undefined;
  return JSON.stringify(input, null, 2);
}
