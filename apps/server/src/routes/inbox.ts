import {
  DismissInboxRequest,
  InboxAnswersRequest,
  ListInboxQuery,
  ResolveInboxRequest,
  RestoreInboxRequest,
} from "@codeden/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { errorMessage } from "../services/errors";
import { retryRunFailed } from "../services/inbox-retry";
import { jsonBody, queryOf } from "./validate";

/**
 * `/api/inbox`: list, counts, resolve in place, retry a failed run, bulk dismiss and its undo
 * (§11.1).
 */
export function inboxRoutes(s: AppServices) {
  return new Hono()
    .get("/", queryOf(ListInboxQuery), (c) => c.json(s.inbox.list(c.req.valid("query"))))
    .get("/counts", (c) => c.json(s.inbox.counts()))
    .post("/answers", jsonBody(InboxAnswersRequest), async (c) => {
      const { answers } = c.req.valid("json");
      const results: { id: string; ok: boolean; error?: string }[] = [];
      for (const { id, answer } of answers) {
        try {
          const item = s.inbox.get(id);
          if (item.status !== "open") throw new Error("Item is not open");
          if (!item.decision) throw new Error("Not a factory decision");
          if (item.sessionId) {
            await s.sessions.send(
              item.sessionId,
              { input: { text: answer, attachments: [] }, whenBusy: "queue" },
              "user",
            );
          }
          s.inbox.close(item, "resolved", { answer, by: "user" });
          results.push({ id, ok: true });
        } catch (error) {
          results.push({ id, ok: false, error: errorMessage(error) });
        }
      }
      const payload = { results, answers: results, items: results };
      return c.json(payload);
    })
    .post("/dismiss", jsonBody(DismissInboxRequest), (c) => {
      const { ids, filter, picked, note } = c.req.valid("json");
      const scope = ids ? { ids, picked } : { filter: filter ?? {} };
      return c.json(s.inbox.dismissMany(scope, note));
    })
    .post("/restore", jsonBody(RestoreInboxRequest), (c) =>
      c.json(s.inbox.restoreMany(c.req.valid("json").ids)),
    )
    .get("/:id", (c) => c.json(s.inbox.get(c.req.param("id"))))
    .post("/:id/resolve", jsonBody(ResolveInboxRequest), async (c) =>
      c.json(await s.inbox.resolve(c.req.param("id"), c.req.valid("json"))),
    )
    .post("/:id/retry", async (c) => {
      const item = await retryRunFailed(
        {
          inbox: s.inbox,
          repo: s.sessionRepo,
          sessions: s.sessions,
          runnable: (provider) => s.factory.providerRunnableNow(provider),
        },
        c.req.param("id"),
      );
      return c.json({ item });
    });
}
