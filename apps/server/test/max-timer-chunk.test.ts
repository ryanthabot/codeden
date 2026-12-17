import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("max-timer chunking", () => {
  it("is not duplicated in auto-retry and role-limit-switch (shared helper owns it)", () => {
    const autoRetry = readFileSync("apps/server/src/services/sessions/auto-retry.ts", "utf8");
    const roleLimit = readFileSync(
      "apps/server/src/services/orchestration/role-limit-switch.ts",
      "utf8",
    );
    const defs = [autoRetry, roleLimit].filter((src) =>
      /(?:const|export const)\s+MAX_TIMER_MS\s*=/.test(src),
    );
    expect(defs).toHaveLength(0);
  });
});
