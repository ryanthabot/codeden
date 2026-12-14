import type {
  ControlNeedsAnswer,
  ControlProject,
  ControlStuck,
  ControlWentLive,
} from "@codeden/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  CircleCheck,
  CircleX,
  Inbox,
  LayoutDashboard,
  RefreshCw,
  Rocket,
  TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import { EmptyState, SectionLabel } from "@/components/common/bits";
import { LiveBadge, ProofLine } from "@/components/control/proof-row";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import { controlKeys } from "@/lib/control";
import { cn } from "@/lib/utils";
import { PageHeader } from "./page-header";

/** Most entries shown per section on the one screen; the rest are one link away. */
const CAP = 4;

// Touch screens get a full-height row (44 px) to tap; the mouse layout keeps its compact rows.
const row =
  "flex min-h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-xs hover:bg-accent focus-visible:bg-accent pointer-coarse:min-h-11 pointer-coarse:py-2";
const moreLink =
  "mt-0.5 inline-block px-1.5 text-3xs text-primary hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center";
const meta = "shrink-0 text-3xs text-muted-foreground tabular-nums";

/** Where a row goes: the factory item, else the session, else the PR, else nowhere. */
function RowLink({
  projectId,
  itemId,
  sessionId,
  prUrl,
  children,
}: {
  projectId: string | null;
  itemId: string | null;
  sessionId: string | null;
  prUrl: string | null;
  children: ReactNode;
}) {
  if (projectId && itemId) {
    return (
      <Link
        className={row}
        to="/projects/$projectId/factory/$itemId"
        params={{ projectId, itemId }}
      >
        {children}
      </Link>
    );
  }
  if (sessionId) {
    return (
      <Link className={row} to="/sessions/$sessionId" params={{ sessionId }}>
        {children}
      </Link>
    );
  }
  if (prUrl) {
    return (
      <a className={row} href={prUrl} target="_blank" rel="noreferrer">
        {children}
      </a>
    );
  }
  return <div className={row}>{children}</div>;
}

function WentLiveRow({ entry, projectId }: { entry: ControlWentLive; projectId: string | null }) {
  return (
    <div className="rounded-md" data-testid="control-finished">
      <RowLink
        projectId={projectId}
        itemId={entry.itemId}
        sessionId={entry.sessionId}
        prUrl={entry.pr?.url ?? null}
      >
        <Rocket className="size-3 shrink-0 text-status-done" aria-hidden />
        <span className="truncate">{entry.title}</span>
        {entry.reverted && (
          <span className="shrink-0 rounded-full bg-status-failed/10 px-1.5 text-3xs text-status-failed">
            reverted
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1.5">
          <LiveBadge proof={entry.proof} />
          <span className={cn(meta, "hidden sm:inline")}>
            {entry.source === "factory" ? "Factory" : "Session"}
          </span>
        </span>
      </RowLink>
      <div className="pr-1.5 pb-1 pl-5">
        <ProofLine proof={entry.proof} />
      </div>
    </div>
  );
}

function StuckRow({ entry, projectId }: { entry: ControlStuck; projectId: string | null }) {
  return (
    <RowLink
      projectId={projectId}
      itemId={entry.itemId}
      sessionId={entry.sessionId}
      prUrl={entry.pr?.url ?? null}
    >
      <TriangleAlert
        className={cn(
          "size-3 shrink-0",
          entry.source === "loop" ? "text-status-waiting" : "text-status-failed",
        )}
        aria-hidden
      />
      <span className="min-w-0">
        <span className="block truncate text-foreground">{entry.title}</span>
        <span className="block truncate text-3xs text-muted-foreground">{entry.reason}</span>
      </span>
    </RowLink>
  );
}

function NeedsAnswerRow({ entry }: { entry: ControlNeedsAnswer }) {
  return (
    <Link className={row} to="/inbox" search={{ item: entry.inboxItemId }}>
      <Inbox className="size-3 shrink-0 text-status-waiting" aria-hidden />
      <span className="min-w-0">
        <span className="block truncate text-foreground">{entry.title}</span>
        {entry.reason && (
          <span className="block truncate text-3xs text-muted-foreground">{entry.reason}</span>
        )}
      </span>
    </Link>
  );
}

/** One short section: a label, its entries (capped) and an explicit line when there are none. */
function Section({
  icon,
  title,
  empty,
  count,
  more,
  children,
}: {
  icon: ReactNode;
  title: string;
  empty: string;
  count: number;
  more?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <SectionLabel className="mb-1 flex items-center gap-1">
        {icon}
        {title}
        {count > 0 && <span className="tabular-nums opacity-70">· {count}</span>}
      </SectionLabel>
      {count === 0 ? (
        <p className="px-1.5 text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul className="space-y-px">{children}</ul>
      )}
      {more}
    </section>
  );
}

/** "Show the rest" for a section capped at `CAP`. */
function ProjectCard({ entry }: { entry: ControlProject }) {
  const projectId = entry.projectId;
  const wentLive = entry.wentLive.slice(0, CAP);
  const stuck = entry.stuck.slice(0, CAP);
  const answers = entry.needsAnswer.slice(0, CAP);
  return (
    <article
      className="min-w-0 rounded-xl border border-border bg-card p-3"
      data-testid="control-project"
    >
      <h2 className="mb-2.5 truncate text-sm font-medium">
        {projectId ? (
          <Link to="/projects/$projectId" params={{ projectId }} className="hover:underline">
            {entry.projectName}
          </Link>
        ) : (
          entry.projectName
        )}
      </h2>
      <div className="space-y-3">
        <Section
          icon={<Rocket className="size-3" aria-hidden />}
          title="Merged today"
          empty="Nothing merged today."
          count={entry.wentLive.length}
          more={
            entry.wentLive.length > CAP && projectId ? (
              <Link className={moreLink} to="/projects/$projectId" params={{ projectId }}>
                +{entry.wentLive.length - CAP} more
              </Link>
            ) : null
          }
        >
          {wentLive.map((w, i) => (
            <li key={`${w.source}:${w.itemId ?? w.sessionId ?? w.pr?.number ?? i}`}>
              <WentLiveRow entry={w} projectId={projectId} />
            </li>
          ))}
        </Section>
        <Section
          icon={<TriangleAlert className="size-3" aria-hidden />}
          title="Stuck"
          empty="Nothing is stuck."
          count={entry.stuck.length}
          more={
            entry.stuck.length > CAP && projectId ? (
              <Link className={moreLink} to="/projects/$projectId" params={{ projectId }}>
                +{entry.stuck.length - CAP} more
              </Link>
            ) : null
          }
        >
          {stuck.map((s, i) => (
            <li key={`${s.source}:${s.itemId ?? s.inboxItemId ?? s.sessionId ?? i}`}>
              <StuckRow entry={s} projectId={projectId} />
            </li>
          ))}
        </Section>
        <Section
          icon={<Inbox className="size-3" aria-hidden />}
          title="Needs an answer"
          empty="Nothing needs an answer."
          count={entry.needsAnswer.length}
          more={
            entry.needsAnswer.length > CAP ? (
              <Link className={moreLink} to="/inbox">
                +{entry.needsAnswer.length - CAP} more · open the inbox
              </Link>
            ) : null
          }
        >
          {answers.map((a) => (
            <li key={a.inboxItemId}>
              <NeedsAnswerRow entry={a} />
            </li>
          ))}
        </Section>
      </div>
    </article>
  );
}

function Loading() {
  return (
    <div role="status" aria-label="Loading the control summary" aria-busy className="space-y-3">
      <Skeleton className="h-3 w-32" />
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-52 rounded-xl" />
        ))}
      </div>
    </div>
  );
}

/**
 * The control page's daily summary across projects: one screen in plain words, per project,
 * what went live, what is stuck and why, and what needs the owner's answer. A read-only
 * roll-up; each project's factory digest stays where it is.
 */
export function ControlPage() {
  const client = useClient();
  const summary = useQuery({
    queryKey: controlKeys.summary,
    queryFn: () => client.controlSummary(),
    refetchInterval: 60_000,
    staleTime: 10_000,
  });
  const data = summary.data;
  const count = data?.projects.length ?? 0;
  return (
    <>
      <PageHeader
        icon={<LayoutDashboard />}
        title="Control"
        meta={data ? `${data.day} · ${count} project${count === 1 ? "" : "s"}` : "Loading…"}
        actions={
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground pointer-coarse:size-10"
            aria-label="Refresh"
            title="Refresh"
            onClick={() => void summary.refetch()}
            disabled={summary.isFetching}
          >
            <RefreshCw className={summary.isFetching ? "animate-spin" : undefined} />
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
        <div className="mx-auto w-full max-w-6xl px-4 py-4 sm:px-6" data-testid="control-page">
          {/* The project grid is grid-cols-1, not a bare single column: a long nowrap row
              must shrink and truncate on a phone instead of widening past the screen. */}
          {!data ? (
            summary.isError ? (
              <EmptyState icon={<CircleX />} title="Couldn't load the summary" className="py-24">
                {summary.error.message}
              </EmptyState>
            ) : (
              <Loading />
            )
          ) : count === 0 ? (
            <EmptyState icon={<CircleCheck />} title="All quiet" className="py-24">
              Nothing merged today, nothing is stuck, and nothing needs an answer.
            </EmptyState>
          ) : (
            <div className="grid grid-cols-1 items-start gap-3 md:grid-cols-2 xl:grid-cols-3">
              {data.projects.map((p) => (
                <ProjectCard key={p.projectId ?? "workspace"} entry={p} />
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
