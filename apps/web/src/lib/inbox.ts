import {
  type InboxItem,
  type InboxItemKind,
  InboxSettlement,
  inboxWaitsOnYou,
} from "@codeden/contracts";

export type InboxFilter = "all" | "asks" | "reviews" | "problems";

export interface InboxGroup {
  id: InboxItemKind;
  title: string;
  items: InboxItem[];
}

const GROUPS: { id: InboxItemKind; title: string; filter: Exclude<InboxFilter, "all"> }[] = [
  { id: "approval", title: "Approvals", filter: "asks" },
  { id: "question", title: "Questions", filter: "asks" },
  { id: "spec_approval", title: "Specs to approve", filter: "asks" },
  { id: "setup_change", title: "Setup changes", filter: "asks" },
  { id: "pr_review", title: "Pull requests ready", filter: "reviews" },
  { id: "spot_check", title: "Spot-checks", filter: "reviews" },
  { id: "run_failed", title: "Failed runs", filter: "problems" },
  { id: "cleanup_failed", title: "Worktrees not removed", filter: "problems" },
  { id: "triage", title: "Triage decisions", filter: "asks" },
  { id: "automation_result", title: "Automation results", filter: "reviews" },
  { id: "message", title: "Messages", filter: "reviews" },
];

const priorityRank = { high: 0, normal: 1, low: 2 };

/** Open items grouped by kind (asks first), sorted by priority then newest. Empty groups dropped. */
export function groupInbox(items: InboxItem[], filter: InboxFilter = "all"): InboxGroup[] {
  const open = items.filter((i) => i.status === "open");
  return GROUPS.filter((g) => filter === "all" || g.filter === filter)
    .map((g) => ({
      id: g.id,
      title: g.title,
      items: open
        .filter((i) => i.kind === g.id)
        .sort(
          (a, b) =>
            priorityRank[a.priority] - priorityRank[b.priority] ||
            Date.parse(b.createdAt) - Date.parse(a.createdAt),
        ),
    }))
    .filter((g) => g.items.length > 0);
}

/**
 * A view's items split for the bulk dismiss (§11.1): the notices it dismisses, and the items that
 * wait on the user (`inboxWaitsOnYou`), which stay. The server applies the same rule.
 */
export function splitForDismiss(items: InboxItem[]): { dismiss: InboxItem[]; stay: InboxItem[] } {
  const dismiss: InboxItem[] = [];
  const stay: InboxItem[] = [];
  for (const item of items) {
    if (item.status !== "open") continue;
    (inboxWaitsOnYou(item) ? stay : dismiss).push(item);
  }
  return { dismiss, stay };
}

/** Count per filter tab. */
export function inboxCounts(items: InboxItem[], conflicts: number): Record<InboxFilter, number> {
  const count = (f: InboxFilter) => groupInbox(items, f).reduce((n, g) => n + g.items.length, 0);
  return {
    all: count("all") + conflicts,
    asks: count("asks") + conflicts,
    reviews: count("reviews"),
    problems: count("problems"),
  };
}

/** Normalize a factory question for grouping (case, whitespace, trailing punctuation). */
export function normalizeFactoryQuestion(text: string): string {
  return text
    .replace(/\\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[.?!,:;]+$/g, "")
    .trim();
}

/** Whether an inbox item is a flagged factory decision (needs a human). */
export function isFlaggedFactoryDecision(item: InboxItem): boolean {
  return !!item.decision && (item.notify === "needs_you" || item.priority === "high");
}

export interface FactoryQuestionGroup {
  /** Normalized question key. */
  key: string;
  normalizedQuestion: string;
  /** One-sentence question. */
  question: string;
  /** The factory's recommendation. */
  recommendation: string;
  /** Up to three option labels, union across repeats (first-come). */
  options: string[];
  /** The repeating decision items in this group. */
  items: InboxItem[];
  /** Repeat count. */
  count: number;
  repeatCount: number;
  repeats: number;
  /** Projects covered. */
  projects: string[];
  /** Sessions covered. */
  sessions: string[];
  /** Item ids. */
  ids: string[];
  /** Whether any repeat is flagged for a human. */
  flagged: boolean;
  needsHuman: boolean;
}

/** Group open factory decision items by normalized question across projects. */
export function groupFactoryQuestions(items: InboxItem[]): FactoryQuestionGroup[] {
  const open = items.filter((i) => i.status === "open" && !!i.decision);
  const map = new Map<string, InboxItem[]>();
  for (const item of open) {
    const key = normalizeFactoryQuestion(item.decision?.question ?? "");
    if (!map.has(key)) map.set(key, []);
    map.get(key)?.push(item);
  }
  const groups: FactoryQuestionGroup[] = [...map.entries()].map(([key, list]) => {
    list.sort(
      (a, b) =>
        (a.priority === "high" ? 0 : a.priority === "normal" ? 1 : 2) -
          (b.priority === "high" ? 0 : b.priority === "normal" ? 1 : 2) ||
        Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    const options: string[] = [];
    for (const item of list) {
      for (const opt of item.decision?.options ?? []) {
        if (!options.includes(opt) && options.length < 3) options.push(opt);
      }
    }
    const first = list[0];
    const flagged = list.some(isFlaggedFactoryDecision);
    return {
      key,
      normalizedQuestion: key,
      question: first?.decision?.question ?? "",
      recommendation: first?.decision?.recommendation ?? "",
      options,
      items: list,
      count: list.length,
      repeatCount: list.length,
      repeats: list.length,
      projects: [...new Set(list.map((i) => i.projectId).filter((x): x is string => !!x))],
      sessions: [...new Set(list.map((i) => i.sessionId).filter((x): x is string => !!x))],
      ids: list.map((i) => i.id),
      flagged,
      needsHuman: flagged,
    };
  });
  groups.sort(
    (a, b) =>
      Number(b.flagged) - Number(a.flagged) ||
      Math.max(...b.items.map((i) => Date.parse(i.createdAt))) -
        Math.max(...a.items.map((i) => Date.parse(i.createdAt))),
  );
  return groups;
}

/** Why the item closed without the user ("PR #12 merged", "PM: issue fixed upstream"), if so. */
export function settledNote(item: InboxItem): string | null {
  const parsed = InboxSettlement.safeParse(item.resolution);
  if (!parsed.success) return null;
  return parsed.data.by === "pm" ? `PM: ${parsed.data.note}` : parsed.data.note;
}
