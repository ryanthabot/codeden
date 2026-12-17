import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerEvent, RunnerEventMessage } from "@codeden/contracts";
import { asc } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { items } from "../src/db/schema";
import { lastAckedSeq } from "../src/events/ingest";
import { ingestRunnerEvents } from "../src/events/ingest-batch";
import { EventStore } from "../src/events/store";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/**
 * Crash safety of batched ingest (issue #6, upstream PR leonvanzyl/codeden#668): a batch
 * and the runner's ack position are one transaction, and the ack is sent only after the
 * commit, so a crash can leave a batch either fully stored or not stored at all — never
 * half-saved — and whatever the runner was never acked is replayed from its journal and
 * stored exactly once. "Crash" here is the durable boundary the code relies on: the
 * database file is closed and reopened (a server restart), and a failure thrown from
 * inside the batch transaction stands in for the process dying mid-commit.
 */

let dir: string;
let file: string;
let database: Database;
let store: EventStore;

function open(): Database {
  database = openDatabase(file);
  store = new EventStore(database.db);
  return database;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeden-ingest-crash-"));
  file = join(dir, "codeden.db");
  open();
  store.append([{ type: "session.created", sessionId: "s1", payload: { session: sampleSession } }]);
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

const TS = "2026-11-07T10:00:00.000Z";
const msg = (seq: number, event: RunnerEvent): RunnerEventMessage => ({
  type: "event",
  seq,
  ts: TS,
  event,
});
const agent = (seq: number, event: AgentEvent): RunnerEventMessage =>
  msg(seq, { kind: "agent", sessionId: "s1", event });
const started = (seq: number) =>
  agent(seq, {
    type: "item.started",
    threadId: "t",
    turnId: "u",
    item: { id: "a", kind: "assistant_message", status: "in_progress", text: "" },
  });
const delta = (seq: number, text: string) =>
  agent(seq, {
    type: "item.delta",
    threadId: "t",
    turnId: "u",
    itemId: "a",
    delta: { type: "text", text },
  });

const transcript = () =>
  database.db
    .select()
    .from(items)
    .orderBy(asc(items.position))
    .all()
    .map((row) => (row.data as { text?: string }).text);

const ptyExits = () => store.listAfter(0, 10_000).filter((e) => e.type === "pty.exited");

describe("ingestRunnerEvents crash safety", () => {
  it("rolls the whole batch back when the crash lands mid-batch, then stores the replay exactly once", () => {
    const headBefore = store.headSeq();
    const batch = [
      msg(1, { kind: "pty.exited", ptyId: "p1", exitCode: 0 }),
      msg(2, { kind: "pty.exited", ptyId: "p2", exitCode: 1 }),
    ];
    // The crash: the store dies while the second event of the batch is being checked,
    // after the first event has been inserted inside the transaction.
    const crashing = (ptyId: string) => {
      if (ptyId === "p2") throw new Error("simulated crash mid-batch");
      return true;
    };
    expect(() =>
      ingestRunnerEvents(database.db, store, "r-sbx", batch, {
        recordId: "rn-1",
        untrusted: true,
        ownsPty: crashing,
      }),
    ).toThrow("simulated crash mid-batch");

    // Restart: nothing of the batch was half-saved, and the ack position never moved,
    // so the runner still holds both events in its journal.
    database.close();
    open();
    expect(store.headSeq()).toBe(headBefore);
    expect(ptyExits()).toEqual([]);
    expect(lastAckedSeq(database.db, "r-sbx")).toBe(0);

    // The replay is stored exactly once, in full.
    const replay = ingestRunnerEvents(database.db, store, "r-sbx", batch, {
      recordId: "rn-1",
      untrusted: true,
      ownsPty: () => true,
    });
    expect(replay.stored.map((m) => m.seq)).toEqual([1, 2]);
    expect(replay.ackSeq).toBe(2);
    expect(ptyExits().map((e) => (e.payload as { ptyId: string }).ptyId)).toEqual(["p1", "p2"]);
    expect(lastAckedSeq(database.db, "r-sbx")).toBe(2);
  });

  it("loses nothing and duplicates nothing when the crash lands after the commit but before the ack", () => {
    const first = [
      agent(1, { type: "thread.started", thread: { id: "t" } }),
      started(2),
      delta(3, "one "),
      delta(4, "two "),
    ];
    const committed = ingestRunnerEvents(database.db, store, "r1", first);
    expect(committed.ackSeq).toBe(4);
    expect(transcript()).toEqual(["one two "]);
    const headAfterCommit = store.headSeq();

    // Crash: the batch committed, but the ack never reached the runner, so it redelivers
    // the same events after the restart; a second batch was still only queued in the
    // intake (never stored, never acked) and likewise comes back from the journal.
    database.close();
    open();

    const redelivered = ingestRunnerEvents(database.db, store, "r1", first);
    expect(redelivered.stored).toEqual([]);
    expect(redelivered.events).toEqual([]);
    expect(store.headSeq()).toBe(headAfterCommit);

    const second = [delta(5, "three "), delta(6, "four")];
    const replayed = ingestRunnerEvents(database.db, store, "r1", second);
    // The two deltas merge into one stored event, carrying the last seq of the run.
    expect(replayed.stored.map((m) => m.seq)).toEqual([6]);
    expect(transcript()).toEqual(["one two three four"]);
    expect(lastAckedSeq(database.db, "r1")).toBe(6);

    // And once acked, a further redelivery is skipped too.
    expect(ingestRunnerEvents(database.db, store, "r1", second).stored).toEqual([]);
    expect(transcript()).toEqual(["one two three four"]);
  });
});
