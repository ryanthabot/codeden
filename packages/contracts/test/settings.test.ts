import { describe, expect, it } from "vitest";
import {
  CustomModel,
  defaultSettings,
  incomeGoalProgress,
  ModelRef,
  Settings,
  speechExcerpt,
} from "../src";

describe("Settings.providers.disabled", () => {
  it("defaults to none, round-trips provider ids and rejects malformed ones", () => {
    expect(defaultSettings().providers.disabled).toEqual([]);
    const parsed = Settings.parse({ providers: { disabled: ["cursor", "antigravity"] } });
    expect(parsed.providers.disabled).toEqual(["cursor", "antigravity"]);
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(() => Settings.parse({ providers: { disabled: ["Not A Provider"] } })).toThrow();
  });
});

describe("Settings.models", () => {
  it("defaults to no favourites or hidden models, so older settings files still parse", () => {
    expect(defaultSettings().models).toEqual({ favorites: [], hidden: {}, custom: {} });
    const older = { providers: { agent: { provider: "codex", model: "default" } } };
    expect(Settings.parse(older).models).toEqual({ favorites: [], hidden: {}, custom: {} });
    // Saved with favourites only, before hidden models existed.
    const withFavorites = { models: { favorites: [{ provider: "claude", model: "opus" }] } };
    expect(Settings.parse(withFavorites).models.hidden).toEqual({});
    // Saved before custom models existed.
    const withHidden = { models: { favorites: [], hidden: { codex: ["gpt-5.5-terra"] } } };
    expect(Settings.parse(withHidden).models.custom).toEqual({});
  });

  it("round-trips custom model ids by provider, with optional labels", () => {
    const custom = {
      claude: [{ id: "claude-opus-6-preview", label: "Opus 6 preview" }, { id: "my-proxy-model" }],
      codex: [],
    };
    const parsed = Settings.parse({ models: { custom } });
    expect(parsed.models.custom).toEqual(custom);
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    // Ids and labels are trimmed.
    expect(CustomModel.parse({ id: "  x-1 ", label: " X " })).toEqual({ id: "x-1", label: "X" });
  });

  it("rejects empty, duplicate and malformed custom models", () => {
    expect(CustomModel.safeParse({ id: "   " }).success).toBe(false);
    expect(CustomModel.safeParse({ id: "x", label: "" }).success).toBe(false);
    expect(() =>
      Settings.parse({ models: { custom: { codex: [{ id: "a" }, { id: "a" }] } } }),
    ).toThrow(/unique/);
    expect(() =>
      Settings.parse({ models: { custom: { "Not A Provider": [{ id: "x" }] } } }),
    ).toThrow();
  });

  it("round-trips favourites as provider and model pairs, in order", () => {
    const favorites = [
      { provider: "codex", model: "gpt-6.1-sol" },
      { provider: "claude", model: "opus" },
    ];
    const parsed = Settings.parse({ models: { favorites } });
    expect(parsed.models.favorites).toEqual(favorites);
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it("round-trips hidden model ids by provider", () => {
    const hidden = { codex: ["gpt-5.5-terra", "gpt-5.6-luna-mini"], claude: [] };
    const parsed = Settings.parse({ models: { hidden } });
    expect(parsed.models.hidden).toEqual(hidden);
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it("rejects malformed entries", () => {
    expect(ModelRef.safeParse({ provider: "codex", model: "" }).success).toBe(false);
    expect(ModelRef.safeParse({ provider: "Not A Provider", model: "x" }).success).toBe(false);
    expect(() => Settings.parse({ models: { favorites: [{ model: "opus" }] } })).toThrow();
    expect(() => Settings.parse({ models: { hidden: { codex: [""] } } })).toThrow();
    expect(() => Settings.parse({ models: { hidden: { "Not A Provider": ["x"] } } })).toThrow();
  });
});

describe("Settings.providers.<role>.models", () => {
  it("defaults to no list and round-trips ordered models with their effort", () => {
    expect(defaultSettings().providers.pm.models).toEqual([]);
    const models = [
      { provider: "opencode", model: "opencode/some-free", effort: null },
      { provider: "opencode", model: "opencode-go/other-free", effort: "high" },
    ];
    const parsed = Settings.parse({ providers: { pm: { models } } });
    expect(parsed.providers.pm.models).toEqual(models);
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    // A settings file from before the list existed still loads.
    expect(
      Settings.parse({ providers: { pm: { provider: "codex" } } }).providers.pm.models,
    ).toEqual([]);
  });

  it("rejects malformed entries", () => {
    expect(() => Settings.parse({ providers: { pm: { models: [{ model: "x" }] } } })).toThrow();
    expect(() =>
      Settings.parse({ providers: { pm: { models: [{ provider: "codex", model: "" }] } } }),
    ).toThrow();
  });

  it("round-trips a project's own lists, which default to none", () => {
    expect(defaultSettings().providers.projectModels).toEqual({});
    const projectModels = {
      p1: {
        pm: [{ provider: "opencode", model: "opencode/a", effort: "high" }],
        agent: [{ provider: "codex", model: "gpt-5.5", effort: null }],
      },
    };
    const parsed = Settings.parse({ providers: { projectModels } });
    expect(parsed.providers.projectModels.p1).toMatchObject(projectModels.p1);
    // A project entry without a role list gets an empty one, not a missing one.
    expect(parsed.providers.projectModels.p1?.orchestrator).toEqual([]);
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
});

describe("Settings.voice.readAloud.content", () => {
  it("defaults to a TL;DR, so settings files from before it existed still load", () => {
    const old = Settings.parse({
      voice: { readAloud: { enabled: true, engine: "elevenlabs" } },
      utilityModel: { jobs: { readAloudSummary: false } },
    });
    expect(old.voice.readAloud.content).toBe("summary");
    expect(old.voice.readAloud.engine).toBe("elevenlabs");
    expect(old.utilityModel.jobs.readAloudSummary).toBe(false);
    expect(defaultSettings().voice.readAloud.content).toBe("summary");
    expect(old.voice.readAloud.announceSpeaker).toBe(true);
  });

  it("round-trips both modes and rejects others", () => {
    for (const content of ["summary", "full"] as const) {
      const parsed = Settings.parse({ voice: { readAloud: { content } } });
      expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
      expect(parsed.voice.readAloud.content).toBe(content);
    }
    expect(() => Settings.parse({ voice: { readAloud: { content: "everything" } } })).toThrow();
    const quiet = Settings.parse({ voice: { readAloud: { announceSpeaker: false } } });
    expect(Settings.parse(JSON.parse(JSON.stringify(quiet))).voice.readAloud.announceSpeaker).toBe(
      false,
    );
  });
});

describe("speechExcerpt", () => {
  it("keeps whole leading sentences that fit", () => {
    expect(speechExcerpt("One. Two is here! Three?", 20)).toBe("One. Two is here!");
    expect(speechExcerpt("One. Two. Three.", 100, 2)).toBe("One. Two.");
  });

  it("cuts a single over-long sentence at a word with an ellipsis", () => {
    const out = speechExcerpt(`${"word ".repeat(100)}end.`, 50);
    expect(out.length).toBeLessThanOrEqual(50);
    expect(out.endsWith("word...")).toBe(true);
  });
});

describe("Settings.sessions", () => {
  it("turns PR feedback on by default, so settings files from before it existed still load", () => {
    expect(defaultSettings().sessions).toEqual({
      prFeedback: true,
      autoRetry: true,
      maxConcurrentTurns: "auto",
      memoryReserveGb: 2,
    });
    expect(Settings.parse({ worktrees: { cleanup: false } }).sessions.prFeedback).toBe(true);
    // Saved before automatic retries existed.
    expect(Settings.parse({ sessions: { prFeedback: false } }).sessions.autoRetry).toBe(true);
  });

  it("round-trips the switch", () => {
    const off = Settings.parse({ sessions: { prFeedback: false } });
    expect(Settings.parse(JSON.parse(JSON.stringify(off)))).toEqual(off);
    expect(off.sessions.prFeedback).toBe(false);
    expect(Settings.safeParse({ sessions: { prFeedback: "yes" } }).success).toBe(false);
  });

  it("round-trips the shared turn limit and its memory reserve", () => {
    const parsed = Settings.parse({ sessions: { maxConcurrentTurns: 4, memoryReserveGb: 1.5 } });
    expect(Settings.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(parsed.sessions.maxConcurrentTurns).toBe(4);
    expect(parsed.sessions.memoryReserveGb).toBe(1.5);
    expect(Settings.parse({}).sessions.maxConcurrentTurns).toBe("auto");
    expect(Settings.safeParse({ sessions: { maxConcurrentTurns: 0 } }).success).toBe(false);
    expect(Settings.safeParse({ sessions: { maxConcurrentTurns: "many" } }).success).toBe(false);
  });
});

describe("Settings.incomeGoal", () => {
  it("defaults to unset fields", () => {
    const ig = defaultSettings().incomeGoal;
    expect(ig.amount).toBeNull();
    expect(ig.period).toBe("monthly");
    expect(ig.currency).toBe("USD");
    expect(ig.currentValue).toBeNull();
    expect(ig.lastUpdatedAt).toBeNull();
    expect(ig.staleAfterDays).toBe(30);
  });
});

describe("incomeGoalProgress", () => {
  const base = {
    amount: 1000,
    period: "monthly" as const,
    currency: "USD",
    sourceLabel: "Manual",
    currentValue: 250,
    lastUpdatedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
    staleAfterDays: 30,
  };

  it("reports unset when no goal amount", () => {
    expect(incomeGoalProgress({ ...base, amount: null })).toEqual({ state: "unset" });
    expect(incomeGoalProgress({ ...base, amount: 0 })).toEqual({ state: "unset" });
  });

  it("reports unknown when source is missing", () => {
    const r1 = incomeGoalProgress(
      { ...base, currentValue: null },
      Date.parse("2026-01-05T00:00:00.000Z"),
    );
    expect(r1.state).toBe("unknown");
    if (r1.state === "unknown") expect(r1.reason).toBe("missing");
    const r2 = incomeGoalProgress(
      { ...base, lastUpdatedAt: null },
      Date.parse("2026-01-05T00:00:00.000Z"),
    );
    expect(r2.state).toBe("unknown");
    if (r2.state === "unknown") expect(r2.reason).toBe("missing");
  });

  it("reports unknown when source is stale", () => {
    const now = Date.parse("2026-02-15T00:00:00.000Z");
    const r = incomeGoalProgress({ ...base }, now);
    expect(r.state).toBe("unknown");
    if (r.state === "unknown") expect(r.reason).toBe("stale");
  });

  it("computes progress when source is fresh", () => {
    const now = Date.parse("2026-01-10T00:00:00.000Z");
    const r = incomeGoalProgress({ ...base }, now);
    expect(r.state).toBe("ok");
    if (r.state === "ok") {
      expect(r.current).toBe(250);
      expect(r.goal).toBe(1000);
      expect(r.remaining).toBe(750);
      expect(r.percent).toBe(25);
      expect(r.sourceLabel).toBe("Manual");
    }
  });
});
