import type {
  ControlModelScore,
  ControlNeedsAnswer,
  ControlProject,
  ControlStuck,
  ControlWentLive,
  IncomeGoalStatus,
  ScorecardDays,
} from "@codeden/contracts";
import { incomeGoalProgress } from "@codeden/contracts";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  BarChart3,
  CircleCheck,
  CircleX,
  Inbox,
  LayoutDashboard,
  RefreshCw,
  Rocket,
  Target,
  TriangleAlert,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Segmented } from "@/components/automations/form-bits";
import { EmptyState, ProviderMark, SectionLabel } from "@/components/common/bits";
import { isHidden } from "@/components/composer/model-picker/hidden";
import { useHiddenModels } from "@/components/composer/model-picker/use-model-settings";
import { LiveBadge, ProofLine } from "@/components/control/proof-row";
import type { ProviderNames } from "@/components/factory/scorecard";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PROVIDER_NAMES, percent } from "@/components/usage/format";
import { useSettings } from "@/components/settings/settings-ui";
import { useClient } from "@/lib/api";
import { controlKeys, useControlModelScores } from "@/lib/control";
import { formatDateTime } from "@/lib/format";
import { useSnapshotData } from "@/lib/queries";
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

function statusText(status: IncomeGoalStatus): string {
  if (status.state === "unset") return "No goal set.";
  if (status.state === "unknown") {
    if (status.reason === "missing") return "Source value missing or not updated.";
    return "Source is stale (not updated recently).";
  }
  return "";
}

function IncomeGoalCard() {
  const { settings, update } = useSettings();
  const income = settings.incomeGoal;

  const status = useMemo<IncomeGoalStatus>(() => incomeGoalProgress(income), [income]);

  const [amount, setAmount] = useState<string>("");
  const [currency, setCurrency] = useState<string>("USD");
  const [sourceLabel, setSourceLabel] = useState<string>("");
  const [currentValue, setCurrentValue] = useState<string>("");
  const [staleAfterDays, setStaleAfterDays] = useState<string>("30");

  const loaded = income != null;
  if (loaded && amount === "" && income.amount != null) setAmount(String(income.amount));
  if (loaded && currency === "USD" && income.currency && income.currency !== "USD")
    setCurrency(income.currency);
  if (loaded && sourceLabel === "" && income.sourceLabel) setSourceLabel(income.sourceLabel);
  if (loaded && currentValue === "" && income.currentValue != null)
    setCurrentValue(String(income.currentValue));
  if (loaded && staleAfterDays === "30" && income.staleAfterDays)
    setStaleAfterDays(String(income.staleAfterDays));

  function saveGoal() {
    const amt = amount.trim() === "" ? null : Number(amount);
    const curVal = currentValue.trim() === "" ? null : Number(currentValue);
    const days = Number(staleAfterDays) || 30;
    update({
      incomeGoal: {
        amount: amt == null || Number.isNaN(amt) ? null : Math.max(0, amt),
        currency: currency.trim() || "USD",
        sourceLabel: sourceLabel.trim(),
        currentValue: curVal == null || Number.isNaN(curVal) ? null : curVal,
        lastUpdatedAt: curVal != null ? new Date().toISOString() : (income.lastUpdatedAt ?? null),
        staleAfterDays: Math.min(365, Math.max(1, Math.floor(days))),
        period: "monthly",
      },
    });
  }

  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm" data-testid="control-income-goal">
      <div className="mb-3 flex items-center gap-2">
        <Target className="size-5 text-muted-foreground" />
        <h2 className="text-lg font-semibold">Income goal (monthly)</h2>
      </div>
      <p className="mb-4 text-sm text-muted-foreground">
        Set a monthly income goal and paste/update the current figure from a source you control.
        CodeDen does not fetch income automatically.
      </p>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="ig-amount">Goal amount</Label>
          <Input
            id="ig-amount"
            type="number"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="e.g. 10000"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ig-currency">Currency</Label>
          <Input
            id="ig-currency"
            value={currency}
            onChange={(e) => setCurrency(e.target.value)}
            placeholder="USD"
          />
        </div>
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="ig-source">Source label</Label>
          <Input
            id="ig-source"
            value={sourceLabel}
            onChange={(e) => setSourceLabel(e.target.value)}
            placeholder='e.g. "Stripe dashboard (manual)"'
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ig-current">Current value (from source)</Label>
          <Input
            id="ig-current"
            type="number"
            value={currentValue}
            onChange={(e) => setCurrentValue(e.target.value)}
            placeholder="Paste current amount"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="ig-stale">Stale after (days)</Label>
          <Input
            id="ig-stale"
            type="number"
            value={staleAfterDays}
            onChange={(e) => setStaleAfterDays(e.target.value)}
          />
        </div>
      </div>

      <div className="mt-4 flex items-center gap-2">
        <Button onClick={saveGoal}>Save</Button>
      </div>

      <div className="mt-6 rounded-lg border bg-muted/30 p-4">
        <h3 className="mb-2 text-sm font-medium">Progress</h3>
        {status.state === "unset" && (
          <p className="text-sm text-muted-foreground">No goal set.</p>
        )}
        {status.state === "unknown" && (
          <p className="text-sm text-amber-600 dark:text-amber-400">
            Unknown — {statusText(status)}{" "}
            {status.sourceLabel ? `(Source: ${status.sourceLabel})` : ""}
            {status.lastUpdatedAt
              ? ` Last updated: ${formatDateTime(status.lastUpdatedAt)}`
              : " Never updated."}
          </p>
        )}
        {status.state === "ok" && (
          <div className="space-y-1 text-sm">
            <p>
              <span className="font-medium">Current:</span> {status.currency}{" "}
              {status.current.toLocaleString()} / {status.currency}{" "}
              {status.goal.toLocaleString()} ({status.period})
            </p>
            <p>
              <span className="font-medium">Remaining:</span> {status.currency}{" "}
              {status.remaining.toLocaleString()}
            </p>
            <p>
              <span className="font-medium">Progress:</span> {status.percent}%
            </p>
            <p className="text-muted-foreground">
              Source: {status.sourceLabel || "Not named"} · Last updated:{" "}
              {status.lastUpdatedAt ? formatDateTime(status.lastUpdatedAt) : "Unknown"}
            </p>
          </div>
        )}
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
  const [days, setDays] = useState<ScorecardDays>(30);
  const scores = useControlModelScores(days);
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const names: ProviderNames = (id) =>
    providers.find((p) => p.id === id)?.displayName ?? PROVIDER_NAMES[id] ?? id;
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
        <div
          className="mx-auto w-full max-w-6xl space-y-6 px-4 py-4 sm:px-6"
          data-testid="control-page"
        >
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
          <IncomeGoalCard />
          <ModelScores days={days} onDays={setDays} scores={scores} names={names} />
        </div>
      </div>
    </>
  );
}

const WINDOWS: Array<{ id: `${ScorecardDays}`; label: string }> = [
  { id: "7", label: "7 days" },
  { id: "30", label: "30 days" },
  { id: "90", label: "90 days" },
];

/** Under this many finished items a row is labelled: one run is not a verdict. */
const SMALL_SAMPLE = 5;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Model scores (#20): accepted, sent back and failed factory work per provider and model across
 * every project, builders and reviewers apart, so a weak model can be dropped from the choices
 * new work uses. The factory scorecards aggregated, not a second tracking pipeline.
 */
function ModelScores({
  days,
  onDays,
  scores,
  names,
}: {
  days: ScorecardDays;
  onDays: (days: ScorecardDays) => void;
  scores: ReturnType<typeof useControlModelScores>;
  names: ProviderNames;
}) {
  const data = scores.data;
  const empty = !!data && data.builders.length === 0 && data.reviewers.length === 0;
  return (
    <section className="space-y-2" data-testid="control-model-scores">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex items-center gap-1 text-sm font-medium">
          <BarChart3 className="size-3.5 text-muted-foreground" aria-hidden />
          Model scores
        </h2>
        <span className="text-2xs text-muted-foreground">
          Accepted, sent back and failed per provider and model, across every project.
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          <Segmented
            label="Window"
            value={`${days}` as const}
            options={WINDOWS}
            onChange={(v) => onDays(Number(v) as ScorecardDays)}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label="Refresh the model scores"
            title="Refresh"
            onClick={() => void scores.refetch()}
            disabled={scores.isFetching}
          >
            <RefreshCw className={scores.isFetching ? "animate-spin" : undefined} />
          </Button>
        </div>
      </div>
      {scores.isError ? (
        <p className="rounded-xl border border-border bg-card px-3 py-6 text-center text-xs text-status-failed">
          Couldn't load the model scores: {scores.error.message}
        </p>
      ) : !data || data.days !== days ? (
        <Skeleton className="h-48 w-full rounded-xl" />
      ) : empty ? (
        <p className="rounded-xl border border-border bg-card px-3 py-6 text-center text-xs text-muted-foreground">
          No data in this window: no finished factory work in the last {days} days. A model appears
          only once its work has finished: no row means no data, not zero failures.
        </p>
      ) : (
        <>
          <Scores title="Builders" hint="Who wrote the work." rows={data.builders} names={names} />
          <Scores
            title="Reviewers"
            hint="Who reviewed it. Work without an agent review names no model."
            rows={data.reviewers}
            names={names}
          />
          <p className="px-1 text-3xs leading-relaxed text-muted-foreground/80">
            Counted from the factory's finished work in the window. <b>Accepted</b> merged
            (including merges reverted since). <b>Sent back</b> counts revise rounds: a review asked
            for changes, or a check failed. <b>Failed</b> is work that failed on its own, without a
            merge. Each item counts for the builder and reviewer of its last attempt; infrastructure
            failures, rejected work and the factory's own reverts don't count. Dropping a model
            hides it from the pickers new work chooses from (Settings → Providers); work already on
            it keeps running.
          </p>
        </>
      )}
    </section>
  );
}

function Scores({
  title,
  hint,
  rows,
  names,
}: {
  title: string;
  hint: string;
  rows: ControlModelScore[];
  names: ProviderNames;
}) {
  return (
    <section className="rounded-xl border border-border bg-card" data-testid="control-scores">
      <header className="flex flex-wrap items-baseline gap-x-2 border-b border-border px-3 py-2">
        <h3 className="text-xs font-medium">{title}</h3>
        <span className="text-2xs text-muted-foreground">{hint}</span>
      </header>
      {rows.length === 0 ? (
        <p className="px-3 py-6 text-center text-xs text-muted-foreground">
          No data in this window.
        </p>
      ) : (
        <Table className="text-xs">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-8 text-2xs">Model</TableHead>
              <TableHead className="h-8 text-right text-2xs" title="Work that merged or failed">
                Finished
              </TableHead>
              <TableHead
                className="h-8 text-right text-2xs"
                title="Merged, and the share of the finished work"
              >
                Accepted
              </TableHead>
              <TableHead
                className="h-8 text-right text-2xs"
                title="Revise rounds: a review asked for changes, or a check failed"
              >
                Sent back
              </TableHead>
              <TableHead className="h-8 text-right text-2xs" title="Failed from its own work">
                Failed
              </TableHead>
              <TableHead
                className="h-8 text-right text-2xs"
                title="Accepted merges reverted because CI on the default branch failed after them"
              >
                Reverted
              </TableHead>
              <TableHead
                className="h-8 text-right text-2xs"
                title="Merges that needed no revise round and weren't reverted"
              >
                First pass
              </TableHead>
              <TableHead className="h-8 text-right text-2xs">Choices</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={`${r.provider}:${r.model ?? ""}`} data-testid="control-score-row">
                <TableCell className="max-w-72 py-1.5">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ProviderMark provider={r.provider} className="size-3.5 text-[8px]" />
                    <span className="font-medium">{names(r.provider)}</span>
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {r.model ?? "default model"}
                    </span>
                  </span>
                </TableCell>
                <Num>
                  {r.finished}
                  {r.finished < SMALL_SAMPLE && (
                    <span
                      className="ml-1 rounded-full bg-status-waiting/10 px-1.5 text-3xs text-status-waiting"
                      title={`${plural(r.finished, "finished item")}: too few to judge this model`}
                    >
                      small sample
                    </span>
                  )}
                </Num>
                <Num>
                  {r.accepted}{" "}
                  <Muted>{percent(r.finished > 0 ? r.accepted / r.finished : null)}</Muted>
                </Num>
                <Num
                  title={`${plural(r.sentBack, "revise round")} over ${plural(r.finished, "finished item")}`}
                >
                  {r.sentBack}
                  <Muted> {(r.finished > 0 ? r.sentBack / r.finished : 0).toFixed(1)}/item</Muted>
                </Num>
                <Num className={cn(r.failed > 0 && "text-status-failed")}>{r.failed}</Num>
                <Num className={cn(r.reverted > 0 && "text-status-failed")}>{r.reverted}</Num>
                <Num title={`${r.firstPass} of ${r.accepted} merges`}>
                  {percent(r.accepted > 0 ? r.firstPass / r.accepted : null)}
                </Num>
                <TableCell className="py-1.5 text-right">
                  <Drop score={r} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/**
 * Drop a model from the choices new work uses: the existing picker-hide setting
 * (`settings.models.hidden`), with its undo. A model the provider chose by default has no id
 * to hide.
 */
function Drop({ score }: { score: ControlModelScore }) {
  const { hidden, toggle } = useHiddenModels();
  const model = score.model;
  if (model === null) {
    return (
      <span
        className="text-3xs text-muted-foreground"
        title="The provider's default model has no id to hide: choose a model in Settings → Providers instead."
      >
        Default
      </span>
    );
  }
  if (isHidden(hidden, score.provider, model)) {
    return (
      <span
        className="text-3xs text-muted-foreground"
        title="Hidden from the pickers: new work no longer offers it. Restore it in Settings → Providers."
      >
        Dropped
      </span>
    );
  }
  return (
    <Button
      variant="ghost"
      size="xs"
      className="text-muted-foreground"
      title="Hide it from the pickers new work chooses from"
      onClick={() => toggle(score.provider, model)}
    >
      Drop
    </Button>
  );
}

function Num(props: { children: ReactNode; className?: string; title?: string }) {
  return (
    <TableCell
      className={cn("py-1.5 text-right whitespace-nowrap tabular-nums", props.className)}
      title={props.title}
    >
      {props.children}
    </TableCell>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-2xs text-muted-foreground">{children}</span>;
}
