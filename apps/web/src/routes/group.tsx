import {
  type CrossProjectPlan,
  type PlanPartState,
  planFinished,
  planPartState,
  projectGroupView,
  type Session,
} from "@codeden/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Pencil,
  Play,
  Trash2,
  Users,
  X,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { GroupDialog } from "@/components/groups/group-dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useClient } from "@/lib/api";
import { ageShort } from "@/lib/format";
import { useSessionLookups, useSnapshot } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { PageHeader } from "./page-header";

const PART_LABELS: Record<PlanPartState, string> = {
  conflict: "Waiting on running work",
  skipped: "Skipped",
  error: "Failed to start",
  planned: "No session yet",
  queued: "Queued",
  starting: "Starting",
  working: "Working",
  waiting: "Needs you",
  idle: "Idle between turns",
  interrupted: "Interrupted",
  done: "Done",
  failed: "Failed",
  stopped: "Stopped",
};

const PART_TONE: Record<PlanPartState, string> = {
  conflict: "text-status-waiting",
  skipped: "text-muted-foreground",
  error: "text-status-failed",
  planned: "text-muted-foreground",
  queued: "text-muted-foreground",
  starting: "text-status-running",
  working: "text-status-running",
  waiting: "text-status-waiting",
  idle: "text-status-idle",
  interrupted: "text-status-waiting",
  done: "text-status-done",
  failed: "text-status-failed",
  stopped: "text-muted-foreground",
};

function PartIcon({ state }: { state: PlanPartState }) {
  if (state === "done") return <CircleCheck className="size-3.5" />;
  if (state === "failed" || state === "error") return <CircleX className="size-3.5" />;
  if (state === "working" || state === "starting") return <Play className="size-3.5" />;
  if (state === "waiting" || state === "conflict") return <Clock className="size-3.5" />;
  return <CircleDashed className="size-3.5" />;
}

/**
 * One group of projects (control page): every member's live status at a glance, its plans, and
 * a brief that starts one tracked session per project. Groups are organisation only.
 */
export function GroupPage({ groupId }: { groupId: string }) {
  const { data } = useSnapshot();
  const client = useClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [brief, setBrief] = useState("");
  const [title, setTitle] = useState("");
  // The snapshot carries only the newest plans per group, so older ones are fetched on demand.
  const [showOlder, setShowOlder] = useState(false);
  const older = useQuery({
    queryKey: ["group-plans", groupId] as const,
    queryFn: () => client.getProjectGroupPlans(groupId),
    enabled: showOlder,
    staleTime: Infinity,
  });
  const plansById = new Map(
    (data?.crossProjectPlans ?? []).filter((p) => p.groupId === groupId).map((p) => [p.id, p]),
  );
  for (const p of older.data ?? []) plansById.set(p.id, p);
  const plans = [...plansById.values()].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
  );
  // Every part's session, fetched by id when the snapshot no longer carries it (an old plan's
  // archived session), so a part never reads as unstarted once its session is gone from the list.
  const sessionsById = useSessionLookups(
    plans.flatMap((p) => p.parts.flatMap((part) => (part.sessionId ? [part.sessionId] : []))),
  );

  if (!data) return null;
  const found = data.projectGroups.find((g) => g.id === groupId);
  if (!found) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
        <div className="mx-auto w-full max-w-3xl space-y-8 px-6 py-8">
          <div className="flex flex-col items-center gap-3 text-center text-sm text-muted-foreground">
            This group doesn't exist (it may have been deleted).
            <Button variant="outline" size="sm" asChild>
              <Link to="/">Back to the control page</Link>
            </Button>
          </div>
          <PlansSection
            plans={plans}
            sessionsById={sessionsById}
            empty="No cross-project plans were started from this group."
          />
        </div>
      </div>
    );
  }
  const group = found;
  const views = projectGroupView(group, data.projects, data.sessions, data.inbox);
  // The plan starts a part per active member and skips archived ones, so the button counts
  // exactly what it will start (the member list still shows every row, archived included).
  const planTargets = views.filter((view) => !view.archived);
  const needsYou = views.reduce((n, v) => n + v.needsYou + v.waiting, 0);

  async function plan() {
    const text = brief.trim();
    if (!text) return;
    setBusy(true);
    try {
      const result = await client.planCrossProject(group.id, {
        brief: text,
        ...(title.trim() ? { title: title.trim() } : {}),
      });
      setBrief("");
      setTitle("");
      const skipped = result.parts.filter((p) => p.start === "skipped" || p.start === "failed");
      if (skipped.length > 0) {
        toast.warning(`Planned in ${result.parts.length - skipped.length} projects`, {
          description: skipped.map((p) => `${p.projectName}: ${p.error}`).join("; "),
        });
      } else {
        toast.success(`Planned in ${result.parts.length} projects`);
      }
    } catch (error) {
      toast.error("Couldn't plan the change", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    try {
      await client.deleteProjectGroup(group.id);
      void navigate({ to: "/" });
    } catch (error) {
      toast.error("Couldn't delete the group", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function removeMember(projectId: string) {
    try {
      await client.updateProjectGroup(group.id, {
        projectIds: group.projectIds.filter((id) => id !== projectId),
      });
    } catch (error) {
      toast.error("Couldn't remove the project from the group", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return (
    <>
      <PageHeader
        icon={<Users />}
        title={group.name}
        meta={`${group.projectIds.length} projects${needsYou > 0 ? ` · ${needsYou} need you` : ""}`}
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
              <Pencil /> Edit group
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setDeleting(true)}>
              <Trash2 /> Delete
            </Button>
          </>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
        <div className="mx-auto w-full max-w-6xl space-y-8 px-6 py-6">
          <section aria-label="Projects in this group">
            <div className="mb-2 flex items-center gap-2">
              <h2 className="text-sm font-semibold">Projects</h2>
              <span className="text-xs text-muted-foreground">
                One group, every project's state without opening it.
              </span>
            </div>
            {views.length === 0 ? (
              <p className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground">
                No projects in this group yet. Use Edit group to add some.
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {views.map((view) => {
                  const project = data.projects.find((p) => p.id === view.projectId);
                  const body = (
                    <>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm font-medium">{view.name}</span>
                        {view.archived && (
                          <span className="text-2xs text-muted-foreground">archived</span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        {view.running > 0 && (
                          <span className="text-status-running">{view.running} running</span>
                        )}
                        {view.waiting > 0 && (
                          <span className="text-status-waiting">{view.waiting} waiting</span>
                        )}
                        {view.needsYou > 0 && (
                          <span className="text-status-waiting">{view.needsYou} need you</span>
                        )}
                        {view.running + view.waiting + view.needsYou === 0 && (
                          <span className="text-muted-foreground">
                            {view.sessions > 0 ? "Nothing active" : "No sessions"}
                          </span>
                        )}
                      </div>
                    </>
                  );
                  return (
                    <div
                      key={view.projectId}
                      className="group relative rounded-xl border bg-card px-3 py-2.5"
                    >
                      {project ? (
                        <Link
                          to="/projects/$projectId"
                          params={{ projectId: view.projectId }}
                          className="block min-w-0"
                        >
                          {body}
                        </Link>
                      ) : (
                        <div className="min-w-0 pr-6">{body}</div>
                      )}
                      <button
                        type="button"
                        onClick={() => void removeMember(view.projectId)}
                        title="Remove from group (keeps its work)"
                        aria-label={`Remove ${view.name} from the group`}
                        className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                      >
                        <X className="size-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section aria-label="Plan a cross-project change" className="max-w-3xl">
            <h2 className="mb-1 text-sm font-semibold">Plan a change across this group</h2>
            <p className="mb-2 text-xs text-muted-foreground">
              One brief, one session per project, each part followed until it is done. Projects busy
              with other work queue behind it.
            </p>
            <Textarea
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder="What should every project do? e.g. Move to the new auth library and update its tests."
              rows={4}
              aria-label="Brief"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Input
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Name (optional)"
                aria-label="Plan name"
                className="h-8 min-w-40 flex-1"
              />
              <Button
                size="sm"
                disabled={busy || !brief.trim() || planTargets.length === 0}
                onClick={() => void plan()}
              >
                <Play /> Plan in {planTargets.length} projects
              </Button>
            </div>
          </section>

          <PlansSection
            plans={plans}
            sessionsById={sessionsById}
            empty="No cross-project plan yet. One brief above starts a part in every project."
            olderControl={
              !older.data && (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  disabled={older.isFetching}
                  onClick={() => {
                    if (showOlder) void older.refetch();
                    else setShowOlder(true);
                  }}
                >
                  {older.isFetching
                    ? "Loading plans…"
                    : older.isError
                      ? "Retry older plans"
                      : "Show older plans"}
                </Button>
              )
            }
          />
        </div>
      </div>
      <GroupDialog open={editing} onOpenChange={setEditing} group={group} />
      <AlertDialog open={deleting} onOpenChange={setDeleting}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {group.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Only the group goes. Its projects, their sessions and history, and its plans stay.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void remove()}>
              Delete group
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** A group's plans, read-only: follow each part's session and what it is doing now. */
function PlansSection({
  plans,
  sessionsById,
  empty,
  olderControl,
}: {
  plans: CrossProjectPlan[];
  sessionsById: ReadonlyMap<string, Session>;
  empty: string;
  /** Extra read-only control after the list, such as loading a group's older plans. */
  olderControl?: ReactNode;
}) {
  return (
    <section aria-label="Cross-project plans">
      <h2 className="mb-2 text-sm font-semibold">Plans</h2>
      {plans.length === 0 ? (
        <p className="text-sm text-muted-foreground">{empty}</p>
      ) : (
        <div className="space-y-3">
          {plans.map((p) => (
            <PlanCard key={p.id} plan={p} sessionsById={sessionsById} />
          ))}
        </div>
      )}
      {olderControl}
    </section>
  );
}

function PlanCard({
  plan,
  sessionsById,
}: {
  plan: CrossProjectPlan;
  sessionsById: ReadonlyMap<string, Session>;
}) {
  const states = plan.parts.map((part) =>
    planPartState(part, part.sessionId ? sessionsById.get(part.sessionId) : undefined),
  );
  const done = states.filter((s) => s === "done").length;
  const finished = planFinished(plan, [...sessionsById.values()]);
  return (
    <article className="rounded-xl border bg-card">
      <header className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <span className="text-sm font-medium">{plan.title ?? "Cross-project plan"}</span>
        <span className="text-2xs text-muted-foreground">{ageShort(plan.createdAt)}</span>
        <span className="ml-auto flex items-center gap-1 text-2xs text-muted-foreground tabular-nums">
          {finished && <CircleCheck className="size-3 text-status-done" />}
          {done}/{plan.parts.length} done
        </span>
      </header>
      <p className="line-clamp-2 px-3 pt-2 text-xs text-muted-foreground">{plan.brief}</p>
      <ul className="divide-y px-3 pb-1 text-sm">
        {plan.parts.map((part) => {
          const state = planPartState(
            part,
            part.sessionId ? sessionsById.get(part.sessionId) : undefined,
          );
          return (
            <li key={part.projectId} className="flex min-w-0 items-center gap-2 py-1.5 text-[13px]">
              <span className={cn("shrink-0", PART_TONE[state])}>
                <PartIcon state={state} />
              </span>
              <span className="truncate font-medium">{part.projectName}</span>
              {part.sessionId ? (
                <Link
                  to="/sessions/$sessionId"
                  params={{ sessionId: part.sessionId }}
                  className={cn("truncate text-xs hover:underline", PART_TONE[state])}
                >
                  {PART_LABELS[state]}
                </Link>
              ) : (
                <span className={cn("truncate text-xs", PART_TONE[state])}>
                  {PART_LABELS[state]}
                </span>
              )}
              {part.error && (
                <span className="truncate text-2xs text-muted-foreground" title={part.error}>
                  {part.error}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </article>
  );
}
