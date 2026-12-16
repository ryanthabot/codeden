import type { ConflictRecord, Notice, SendOnceRecord } from "@codeden/contracts";
import { index, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Orchestration projections (§8): typed notices, persisted conflicts and sent send-once
 * instructions (#24). Written in the same transaction as their events (`notice.created`,
 * `notice.delivered`, `conflict.created`, `send_once.created`).
 */

const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

export const notices = sqliteTable(
  "notices",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    target: text("target").notNull(),
    projectId: text("project_id"),
    sessionId: text("session_id"),
    notice: json<Notice>("notice").notNull(),
    createdAt: text("created_at").notNull(),
    deliveredAt: text("delivered_at"),
    /** Not delivered before this time (a scheduled wake-up); null: at once. */
    notBefore: text("not_before"),
  },
  (t) => [
    index("notices_target").on(t.target, t.projectId, t.deliveredAt),
    index("notices_created").on(t.createdAt),
  ],
);

/** Conflict details; the status lives on the `conflict` inbox item with the same id. */
export const conflicts = sqliteTable(
  "conflicts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id"),
    record: json<ConflictRecord>("record").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("conflicts_project").on(t.projectId)],
);

/**
 * The owner's project groups (control page): a name and its member project ids. Organisation
 * only; written from `projectGroup.saved` / `projectGroup.deleted`.
 */
export const projectGroups = sqliteTable("project_groups", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  projectIds: json<string[]>("project_ids").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/** Cross-project plans planned from a group, with their parts; written from `crossProjectPlan.created`. */
export const crossProjectPlans = sqliteTable(
  "cross_project_plans",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    // The plan is validated on the way out (`rowToCrossProjectPlan`), like every contract row.
    plan: json<unknown>("plan").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("cross_project_plans_group").on(t.groupId, t.createdAt)],
);

/** Sent send-once instructions (#24): the parts as sent; live part state is read at list time. */
export const sendOnces = sqliteTable(
  "send_onces",
  {
    id: text("id").primaryKey(),
    record: json<SendOnceRecord>("record").notNull(),
    sentAt: text("sent_at").notNull(),
  },
  (t) => [index("send_onces_sent").on(t.sentAt)],
);
