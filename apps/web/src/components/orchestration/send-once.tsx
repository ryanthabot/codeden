import type { SendOncePartStatus, SendOncePreviewPart, SendOnceResult } from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown, Plus, Send, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useClient } from "@/lib/api";
import { ageShort } from "@/lib/format";
import { useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";

/**
 * "Send once" on the control page (#24): paste one long multi-project instruction, check
 * (and edit) the split, then send — one session per part, tracked in this panel until
 * every part is done. Nothing starts before the send, and cancelling sends nothing.
 */

const SEND_ONCE_KEY = ["send-once"] as const;

const partStatusLabel: Record<SendOncePartStatus, string> = {
  unassigned: "No project",
  queued: "Queued",
  running: "Running",
  needs_you: "Needs you",
  conflict: "Conflict in your inbox",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

/** A preview part as the owner edits it: strings throughout, empty title means "derive one". */
interface EditablePart {
  /** Stable row identity while editing (parts have no id until they are sent). */
  key: number;
  projectId: string | null;
  text: string;
  title: string;
  reason: string | null;
}

const selectClass =
  "h-8 w-full rounded-md border border-input bg-background px-2 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function SendOncePanel() {
  const client = useClient();
  const queryClient = useQueryClient();
  const projects = useSnapshotData((s) => s.projects.filter((p) => !p.archivedAt), []);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [parts, setParts] = useState<EditablePart[]>([]);
  const [result, setResult] = useState<SendOnceResult | null>(null);
  const nextKey = useRef(0);
  const editable = (part: SendOncePreviewPart): EditablePart => ({
    key: nextKey.current++,
    projectId: part.projectId,
    text: part.text,
    title: part.title ?? "",
    reason: part.reason,
  });

  const sends = useQuery({
    queryKey: SEND_ONCE_KEY,
    queryFn: () => client.orchestration.listSendOnce(),
    // Live per-part status comes from the sessions, so poll while anything is unfinished.
    refetchInterval: (query) =>
      query.state.data?.some((s) => s.status === "in_progress") ? 3_000 : false,
  });
  const activeCount = sends.data?.filter((s) => s.status === "in_progress").length ?? 0;

  const preview = useMutation({
    mutationFn: (value: string) => client.orchestration.previewSendOnce(value),
    onSuccess: (p) => {
      setPreviewId(p.id);
      setParts(p.parts.map(editable));
      setResult(null);
      setOpen(true);
    },
    onError: (e) => toast.error("Could not split the instruction", { description: e.message }),
  });
  const send = useMutation({
    mutationFn: () =>
      client.orchestration.sendOnce({
        previewId: previewId ?? "",
        parts: parts.map((p) => ({
          projectId: p.projectId,
          text: p.text.trim(),
          title: p.title.trim() || null,
        })),
      }),
    onSuccess: (r) => {
      setResult(r);
      setPreviewId(null);
      setParts([]);
      setText("");
      setOpen(true);
      void queryClient.invalidateQueries({ queryKey: SEND_ONCE_KEY });
    },
    onError: (e) => toast.error("Send once failed", { description: e.message }),
  });

  const patchPart = (index: number, patch: Partial<EditablePart>) =>
    setParts((current) => current.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  const cancelPreview = () => {
    setPreviewId(null);
    setParts([]);
  };
  const canSend =
    previewId !== null && parts.length > 0 && parts.every((p) => p.text.trim().length > 0);

  return (
    <section aria-label="Send once" className="shrink-0 border-b bg-muted/15">
      <div className="mx-auto max-w-[48rem] px-3 py-1">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Send className="size-4" />
          Send once
          {activeCount > 0 && (
            <span className="tabular-nums text-status-waiting">{activeCount} in progress</span>
          )}
          <ChevronDown
            className={cn("size-3 shrink-0 motion-safe:transition-transform", open && "rotate-180")}
          />
        </button>
      </div>
      {open && (
        <div className="workspace-enter mx-auto max-h-[42dvh] max-w-[48rem] overflow-y-auto px-3 pb-3 scroll-thin">
          {previewId === null ? (
            <div className="space-y-2 px-1">
              <Textarea
                value={text}
                onChange={(e) => setText(e.target.value)}
                rows={3}
                aria-label="One instruction for several projects"
                placeholder={
                  "Paste one instruction for several projects, one line or bullet per project — e.g. “Fix the login bug in Shop”"
                }
                className="text-[13px]"
              />
              <p className="text-xs text-muted-foreground">
                Nothing starts yet: you check the split per project before sending. “In all my
                projects” sends a part to every project; a part naming no project (or several) is
                flagged for you to assign.
              </p>
              <Button
                size="sm"
                disabled={text.trim().length === 0 || preview.isPending}
                onClick={() => preview.mutate(text.trim())}
              >
                Preview split
              </Button>
            </div>
          ) : (
            <div className="space-y-2 px-1">
              {parts.map((part, index) => (
                <div
                  key={part.key}
                  className="space-y-1.5 rounded-lg border border-border bg-background/60 p-2.5"
                >
                  <div className="flex items-center gap-2">
                    <select
                      aria-label={`Project for part ${index + 1}`}
                      className={cn(selectClass, "max-w-44 shrink-0")}
                      value={part.projectId ?? ""}
                      onChange={(e) => patchPart(index, { projectId: e.target.value || null })}
                    >
                      <option value="">No project</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <Input
                      aria-label={`Title for part ${index + 1}`}
                      value={part.title}
                      onChange={(e) => patchPart(index, { title: e.target.value })}
                      placeholder="Title (optional)"
                      className="h-8 text-[13px]"
                    />
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Remove part ${index + 1}`}
                      onClick={() => setParts((current) => current.filter((_, i) => i !== index))}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                  <Textarea
                    aria-label={`Text for part ${index + 1}`}
                    value={part.text}
                    rows={2}
                    onChange={(e) => patchPart(index, { text: e.target.value })}
                    className="text-[13px]"
                  />
                  {!part.projectId && part.reason && (
                    <p className="text-xs text-status-waiting">{part.reason}</p>
                  )}
                </div>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setParts((current) => [
                      ...current,
                      {
                        key: nextKey.current++,
                        projectId: null,
                        text: "",
                        title: "",
                        reason: null,
                      },
                    ])
                  }
                >
                  <Plus /> Add part
                </Button>
                <span className="ml-auto flex gap-2">
                  <Button size="sm" variant="ghost" onClick={cancelPreview}>
                    Cancel
                  </Button>
                  <Button
                    size="sm"
                    disabled={!canSend || send.isPending}
                    onClick={() => send.mutate()}
                  >
                    <Send /> Send {parts.filter((p) => p.projectId).length} part
                    {parts.filter((p) => p.projectId).length === 1 ? "" : "s"}
                  </Button>
                </span>
              </div>
            </div>
          )}

          {result && (
            <p className="px-1 pt-2 text-[13px] text-muted-foreground" role="status">
              Sent: {result.items.filter((i) => i.sessionId).length} started
              {result.items.some((i) => i.status === "conflict") &&
                `, ${result.items.filter((i) => i.status === "conflict").length} waiting on a conflict in your inbox`}
              {result.items.some((i) => i.status === "failed" || i.status === "skipped") &&
                `, ${result.items.filter((i) => i.status === "failed" || i.status === "skipped").length} not started`}
              {result.unassigned.length > 0 &&
                `; ${result.unassigned.length} had no project and were not sent`}
              . Tracked below until done.
            </p>
          )}

          {sends.data && sends.data.length > 0 && (
            <ul className="space-y-2 pt-3" aria-label="Sent instructions">
              {sends.data.map((record) => (
                <li
                  key={record.id}
                  className="rounded-lg border border-border bg-background/60 px-3 py-2"
                >
                  <div className="flex items-baseline justify-between gap-3 text-[13px]">
                    <span className="min-w-0 truncate font-medium" title={record.originalText}>
                      {record.originalText}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {record.status === "done" ? "Done" : "In progress"} ·{" "}
                      {ageShort(record.sentAt)}
                    </span>
                  </div>
                  <ul className="mt-1.5 space-y-1">
                    {record.parts.map((part) => (
                      <li key={part.id} className="flex items-baseline gap-2 text-[13px]">
                        <span className="min-w-0 flex-1 truncate">
                          <span className="text-muted-foreground">
                            {part.projectName ?? "No project"}
                          </span>
                          {" · "}
                          {part.title || part.text}
                          {part.progress && (
                            <span className="text-muted-foreground"> · {part.progress.text}</span>
                          )}
                          {part.error && <span className="text-destructive"> · {part.error}</span>}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {partStatusLabel[part.status]}
                        </span>
                        {part.sessionId && (
                          <Link
                            to="/sessions/$sessionId"
                            params={{ sessionId: part.sessionId }}
                            className="shrink-0 text-xs text-primary hover:underline"
                          >
                            Open
                          </Link>
                        )}
                        {!part.sessionId && part.conflictId && (
                          <Link
                            to="/inbox"
                            search={{ item: part.conflictId }}
                            className="shrink-0 text-xs text-primary hover:underline"
                          >
                            Resolve
                          </Link>
                        )}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
