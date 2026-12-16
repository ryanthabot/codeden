import { closeSync, existsSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { type Session, StartSessionResponse } from "@codeden/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startHarness, waitUntil } from "./support/harness";

const MiB = 1024 ** 2;
/** Whole MiB so every write length is an integer: 1.1 GiB, and 410 MiB (three of them fill a 1 GiB budget). */
const BIG = 1126 * MiB;
const PART = 410 * MiB;
let h: Harness;

beforeAll(async () => {
  // node_modules is a known build directory: big, but disposable, so a worktree holding it
  // is still clean enough to release.
  h = await startHarness({}, { ".gitignore": "node_modules/\n" });
});

afterAll(async () => {
  await h?.close();
});

const services = () => h.server.services;

/** Fill a worktree's ignored build output, so its folder is big without unsaved work. */
function fill(path: string, bytes: number) {
  const dir = join(path, "node_modules", "blob");
  mkdirSync(dir, { recursive: true });
  const chunk = Buffer.alloc(8 * MiB, 1);
  const fd = openSync(join(dir, "blob.bin"), "w");
  try {
    for (let left = bytes; left > 0; left -= chunk.length) {
      writeSync(fd, chunk, 0, Math.min(left, chunk.length));
    }
  } finally {
    closeSync(fd);
  }
}

const priced = (s: Session) => ({
  ...s,
  pr: { number: 3, url: "https://github.com/acme/app/pull/3", state: "merged" as const },
});
const started = (s: Session) => ({ ...s, status: "completed" as const });

/** Start a session and leave it with a worktree of `bytes`, as `change` makes it. */
async function sessionWith(
  bytes: number,
  change: (s: Session) => Session,
): Promise<{ id: string; path: string }> {
  const id = await h.startFakeSession();
  const s = (await h.detail(id)).session;
  const path = s.worktreePath as string;
  fill(path, bytes);
  services().sessionRepo.update(id, change);
  return { id, path };
}

/** A new session that the budget may hold back: resolves once it is idle or queued. */
async function startAndSettle(): Promise<{ status: string; reason?: string }> {
  const res = await h.api("POST", "/sessions", {
    projectId: h.projectId,
    provider: "fake",
    purpose: `Fake ${Math.random()}`,
    input: { text: "hello" },
  });
  const reply = StartSessionResponse.parse(res.body);
  if (reply.status !== "started") return { status: reply.status };
  const s = await waitUntil(async () => {
    const next = (await h.detail(reply.sessionId)).session;
    return next.status === "idle" || next.status === "queued" ? next : undefined;
  }, 30_000);
  return { status: s.status, reason: s.workspace?.waiting?.reason };
}

describe("worktree cleanup under budget pressure", () => {
  it("releases merged work so a new start gets a worktree instead of waiting", async () => {
    await h.api("PATCH", "/settings", { worktrees: { budgetGiB: 1, reserveGiB: 0 } });
    await sessionWith(BIG, (s) => priced(started(s)));
    await services().worktreeCleanup.storage.meter.refresh();

    const outcome = await startAndSettle();
    expect(outcome.reason).toBeUndefined();
    expect(outcome.status).toBe("idle");
  });

  it("releases merged work first, then pushed branches, and keeps unmerged ended work", async () => {
    await h.api("PATCH", "/settings", { worktrees: { budgetGiB: 1, reserveGiB: 0 } });
    const merged = await sessionWith(PART, (s) => priced(started(s)));
    const pushed = await sessionWith(PART, (s) => ({
      ...started(s),
      pr: { number: 4, url: "https://github.com/acme/app/pull/4", state: "open" },
    }));
    const ended = await sessionWith(PART, started);
    await services().worktreeCleanup.storage.meter.refresh();

    const removed = await services().worktreeCleanup.sweep();
    expect(removed).toEqual([merged.id, pushed.id]);
    expect(existsSync(merged.path)).toBe(false);
    expect(existsSync(pushed.path)).toBe(false);
    expect(existsSync(ended.path)).toBe(true);
  });

  it("never removes the worktree of a session that is still running", async () => {
    await h.api("PATCH", "/settings", { worktrees: { budgetGiB: 1, reserveGiB: 0 } });
    const running = await sessionWith(BIG, (s) => ({ ...s, status: "running" }));
    const spare = await sessionWith(BIG, (s) => priced(started(s)));
    await services().worktreeCleanup.storage.meter.refresh();

    const removed = await services().worktreeCleanup.sweep();
    // The sweep did free space, just not the running session's.
    expect(removed).toContain(spare.id);
    expect(removed).not.toContain(running.id);
    expect(existsSync(running.path)).toBe(true);
    expect(services().sessionRepo.get(running.id).worktreeRemovedAt).toBeFalsy();
    services().sessionRepo.update(running.id, (s) => ({ ...s, status: "completed" }));
  });

  it("never removes a worktree with uncommitted changes", async () => {
    await h.api("PATCH", "/settings", { worktrees: { budgetGiB: 1, reserveGiB: 0 } });
    const dirty = await sessionWith(BIG, (s) => priced(started(s)));
    const notes = join(dirty.path, "notes.txt");
    writeFileSync(notes, "not committed\n");
    const spare = await sessionWith(BIG, (s) => priced(started(s)));
    await services().worktreeCleanup.storage.meter.refresh();

    const removed = await services().worktreeCleanup.sweep();
    expect(removed).toContain(spare.id);
    expect(removed).not.toContain(dirty.id);
    expect(existsSync(notes)).toBe(true);
    expect(services().sessionRepo.get(dirty.id).worktreeRemovedAt).toBeFalsy();
  });
});
