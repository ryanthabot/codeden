import { describe, expect, it } from "vitest";
import { classifyOpenCodeError } from "../src/opencode/errors";

// Issue #72: OpenCode wraps every SQL failure in "Failed to execute statement", so the
// classifier's generic match reported permanent errors (a constraint violation, a missing
// table) as transient and the auto-retry service waited ~7 minutes before failing the turn.

const error = (message: string) => ({ type: "session.execution.failed", message });

describe("classifyOpenCodeError", () => {
  it.each([
    "Failed to execute statement: UNIQUE constraint failed: session.id",
    "Failed to execute statement: no such table: session",
    "Failed to execute statement: database disk image is malformed",
  ])("classifies a permanent SQL error as fatal: %s", (message) => {
    expect(classifyOpenCodeError(error(message)).kind).toBe("fatal");
  });

  it.each([
    "Failed to execute statement: database is locked",
    "Failed to execute statement: SQLITE_BUSY",
    "Failed to execute statement: SQLITE_LOCKED: database table is locked",
    "Failed to execute statement: database or disk is full",
    "SQLITE_BUSY",
    "Storage is in use by another process",
  ])("keeps a busy, locked or full database transient: %s", (message) => {
    expect(classifyOpenCodeError(error(message)).kind).toBe("transient");
  });
});
