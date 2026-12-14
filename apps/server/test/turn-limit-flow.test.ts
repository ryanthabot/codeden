import { join } from "node:path";
import type { RunnerCommandName, RunnerCommandOf, UserInput } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpTokenStore } from "../src/mcp/tokens";
import type { ProjectService } from "../src/services/projects/project-service";
import type { RunnerPort } from "../src/services/runner-port";
import { SessionLauncher } from "../src/services/sessions/launcher";
import { SessionLifecycle } from "../src/services/sessions/lifecycle";
import { Outbox } from "../src/services/sessions/outbox";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { TurnSlots } from "../src/services/sessions/turn-slots";
import type { UtilityService } from "../src/services/utility";
import type { SettingsStore } from "../src/settings-store";
import { createGithubEnv, type GithubEnv } from "./support/github-env";
import { waitUntil } from "./support/harness";

type Command = RunnerCommandOf<RunnerCommandName>;

const GiB = 1024 ** 3;

let env: GithubEnv;
let launcher: SessionLauncher;
let sessions: SessionService;
let lifecycle: SessionLifecycle;
let slots: TurnSlots;
/** Free memory the admission sees. */
let freeMemory: number;
/** Provider sessions opened, and turns sent to an open one. */
let starts: number;
let sends: number;

const input = (text: string): UserInput => ({ text, attachments: [] });

beforeEach(() => {
  env = createGithubEnv();
  freeMemory = 64 * GiB;
  starts = 0;
  sends = 0;
  slots = new TurnSlots({
    limit: () => 1,
    availableMemory: async () => freeMemory,
    reserveBytes: () => 2 * GiB,
  });
  const runner = {
    isConnected: () => true,
    runnerId: () => "r1",
    providers: () => [],
    mcpProxyUrl: () => null,
    waitForConnection: async () => true,
    request: (async (command: Command) => {
      if (command.name === "workspace.prepare") {
        return { cwd: env.dir, branch: null, created: true };
      }
      if (command.name === "session.start") {
        starts++;
        return { resumeToken: "resume-1" };
      }
      if (command.name === "session.send") sends++;
      return {};
    }) as RunnerPort["request"],
  } as unknown as RunnerPort;
  const tokens = new McpTokenStore(env.db.db);
  launcher = new SessionLauncher({
    repo: env.repo,
    projects: { get: () => env.githubProject } as unknown as ProjectService,
    runner,
    inbox: env.inbox,
    home: env.dir,
    worktreesDir: join(env.dir, "wt"),
    orchestratorDir: join(env.dir, "orchestrator"),
    tokens,
    turnSlots: slots,
  });
  sessions = new SessionService({
    repo: env.repo,
    projects: { get: () => env.githubProject } as unknown as ProjectService,
    runner,
    inbox: env.inbox,
    launcher,
    outbox: new Outbox(env.db.db, env.store),
    artifacts: {
      externalizeAttachments: (i: UserInput) => i,
      resolveAttachments: (i: UserInput) => i,
    },
    tokens,
    turnSlots: slots,
  } as unknown as SessionServiceDeps);
  lifecycle = new SessionLifecycle({
    db: env.db.db,
    store: env.store,
    repo: env.repo,
    sessions,
    settings: {} as SettingsStore,
    utility: {} as UtilityService,
    tokens,
    turnSlots: slots,
  });
  lifecycle.start();
});

afterEach(async () => {
  lifecycle.stop();
  // Let the lifecycle's deferred queue drain run before the database closes.
  await new Promise((resolve) => setImmediate(resolve));
  await env.close();
});

describe("one shared turn limit across projects (issue #4)", () => {
  it("queues a start behind a running turn, then starts it when the turn ends", async () => {
    const first = env.addSession({ status: "starting", projectId: env.githubProject.id });
    const second = env.addSession({ status: "starting", projectId: env.localProject.id });

    await launcher.launch(first.id, { input: input("one"), workspace: { mode: "worktree" } });
    expect(starts).toBe(1);
    expect(env.repo.get(first.id).status).toBe("running");

    await launcher.launch(second.id, { input: input("two"), workspace: { mode: "worktree" } });
    const queued = env.repo.get(second.id);
    expect(starts).toBe(1);
    expect(queued.status).toBe("queued");
    expect(queued.workspace?.waiting?.code).toBe("turn");
    expect(queued.workspace?.waiting?.reason).toMatch(/free turn/i);
    expect(queued.workspace?.waiting?.position).toBe(1);

    // The first turn ends: the queued start gets the slot.
    env.repo.update(first.id, (s) => ({ ...s, status: "idle" }));
    await waitUntil(() => starts === 2 || undefined);
    expect(env.repo.get(second.id).status).toBe("running");
  });

  it("keeps a message queued for a turn and delivers it when one frees", async () => {
    const busy = env.addSession({ status: "starting" });
    await launcher.launch(busy.id, { input: input("one"), workspace: { mode: "worktree" } });

    const other = env.addSession({
      status: "idle",
      cwd: join(env.dir, "other"),
      worktreePath: null,
    });
    const res = await sessions.send(other.id, { input: input("two"), whenBusy: "queue" });
    expect(res.status).toBe("queued");
    expect(sends).toBe(0);
    expect(sessions.hasOutbox(other.id)).toBe(true);
    expect(env.repo.get(other.id).workspace?.waiting?.code).toBe("turn");

    env.repo.update(busy.id, (s) => ({ ...s, status: "idle" }));
    await waitUntil(() => sends === 1 || undefined);
    expect(sessions.hasOutbox(other.id)).toBe(false);
  });

  it("starts no turn below the memory reserve, but the orchestrator still runs", async () => {
    freeMemory = 1 * GiB;
    const agent = env.addSession({ status: "starting" });
    await launcher.launch(agent.id, { input: input("one"), workspace: { mode: "worktree" } });
    expect(starts).toBe(0);
    expect(env.repo.get(agent.id).workspace?.waiting?.reason).toMatch(/memory/i);

    const orchestrator = env.addSession({
      status: "starting",
      role: "orchestrator",
      projectId: null,
    });
    await launcher.launch(orchestrator.id, {
      input: input("coordinate"),
      workspace: { mode: "worktree" },
    });
    expect(starts).toBe(1);
  });
});
