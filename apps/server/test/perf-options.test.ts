import { describe, expect, it } from "vitest";
import { sessionCounts } from "../scripts/perf-options";

/**
 * Regression test for #186: PowerShell passes an unquoted `--sessions 5,15` as two words
 * (`5` `15`), and only the first one used to be read, silently measuring fewer sessions.
 */
describe("the benchmark's --sessions option", () => {
  it("reads comma-separated counts", () => {
    expect(sessionCounts(["--sessions", "5,15"])).toEqual([5, 15]);
  });

  it("reads the words PowerShell makes of an unquoted comma list", () => {
    expect(sessionCounts(["--sessions", "5", "15"])).toEqual([5, 15]);
  });

  it("stops at the next flag, and falls back when the option is missing", () => {
    expect(sessionCounts(["--sessions", "5", "15", "--json"])).toEqual([5, 15]);
    expect(sessionCounts(["--json"])).toEqual([5, 15, 30]);
  });

  it("keeps positive integers only, sorted", () => {
    expect(sessionCounts(["--sessions", "30", "5", "0", "x"])).toEqual([5, 30]);
  });
});
