import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FactoryLimits,
  type Project,
  planPartState,
  type Session,
  type StartSessionRequest,
  type StartSessionResponse,
} from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { ProjectGroupsService } from "../src/services/project-groups/project-groups-service";
import { ProjectService } from "../src/services/projects/project-service";
import { SessionRepo } from "../src/services/sessions/repo";
import type { SessionService } from "../src/services/sessions/session-service";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

const ts = "2026-12-14T10:00:00.000Z";

interface Env {
  dir: string;
  db: Database;
  store: EventStore;
  repo: SessionRepo;
  projects: ProjectService;
  groups: ProjectGroupsService;
  /** Start requests the plan made, in order. */
  starts: StartSessionRequest[];
  /** What the next starts answer; the default creates a running session. */
  script: Array<(req: StartSessionRequest) => StartSessionResponse | Promise<StartSessionResponse>>;
  addProject: (id: string, name: string, over?: Partial<Project>) => Project;
  /** A second service over the same database and log (a server restart). */
  restart: () => ProjectGroupsService;
  close: () => Promise<void>;
}

const envs: Env[] = [];

function createEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "codeden-groups-"));
  const db = openDatabase(join(dir, "codeden.db"));
  const store = new EventStore(db.db);
  const repo = new SessionRepo(db.db, store);
  const projects = new ProjectService({
    db: db.db,
    store,
    exec: async () => ({
      code: 0,
      stdout: "",
      stderr: "",
      notFound: false,
      timedOut: false,
      path: null,
    }),
    projectsDir: dir,
  });
  const starts: StartSessionRequest[] = [];
  const script: Env["script"] = [];
  const sessions = {
    start: async (req: StartSessionRequest): Promise<StartSessionResponse> => {
      starts.push(req);
      const next = script.shift();
      if (next) return next(req);
      const id = randomUUID();
      const session: Session = {
        ...sampleSession,
        id,
        projectId: req.projectId,
        startedBy: req.startedBy,
        purpose: req.purpose ?? "work",
        workKey: req.workKey ?? "request:work",
        scope: { projectId: req.projectId },
        title: req.title ?? null,
        status: "running",
        cwd: dir,
        createdAt: ts,
        updatedAt: ts,
      };
      repo.create(session, {
        workspaceMode: "worktree",
        workspaceFallback: null,
        forced: null,
        queuedBehind: [],
      });
      return { status: "started", sessionId: id };
    },
  } as unknown as SessionService;
  const build = () => new ProjectGroupsService({ db: db.db, store, projects, sessions });
  const env: Env = {
    dir,
    db,
    store,
    repo,
    projects,
    groups: build(),
    starts,
    script,
    addProject: (id, name, over = {}) => {
      const project = {
        id,
        name,
        slug: id,
        path: join(dir, id),
        kind: "local",
        isGitRepo: false,
        defaultBranch: null,
        defaultProvider: null,
        defaultModel: null,
        defaultEffort: null,
        autonomy: null,
        autonomyMode: "assisted",
        visionPath: ".codeden/VISION.md",
        factoryLimits: FactoryLimits.parse({}),
        killSwitch: false,
        timezone: null,
        agentCiEnv: true,
        blockTrainingModels: true,
        execution: { backend: "local" },
        pinned: false,
        sortOrder: 0,
        createdAt: ts,
        updatedAt: ts,
        archivedAt: null,
        ...over,
      } as Project;
      mkdirSync(project.path, { recursive: true });
      store.append([{ type: "project.created", sessionId: null, payload: { project } }]);
      return project;
    },
    restart: build,
    close: async () => {
      db.close();
      await removeTree(dir);
    },
  };
  envs.push(env);
  return env;
}

afterEach(async () => {
  const env = envs.pop();
  if (env) await env.close();
});

describe("project groups", () => {
  it("creates, renames, regroups and deletes a group, and keeps it across a restart", () => {
    const env = createEnv();
    const one = env.addProject("p1", "One");
    const two = env.addProject("p2", "Two");
    const group = env.groups.create({ name: "Client work", projectIds: [one.id, two.id] });
    expect(group.projectIds).toEqual(["p1", "p2"]);

    // A restart reads the projection back (and the event log has the change).
    expect(env.restart().get(group.id)).toEqual(group);
    const events = env.store.listAfter(0).map((e) => e.type);
    expect(events).toContain("projectGroup.saved");

    const renamed = env.groups.update(group.id, { name: "Client work (Q1)" });
    expect(renamed.name).toBe("Client work (Q1)");
    const regrouped = env.groups.update(group.id, { projectIds: ["p2"] });
    expect(regrouped.projectIds).toEqual(["p2"]);

    env.groups.delete(group.id);
    expect(env.groups.list()).toEqual([]);
    // The projects are untouched.
    expect(env.projects.get("p1").name).toBe("One");
    expect(env.projects.get("p2").name).toBe("Two");
  });

  it("refuses members that aren't active projects", () => {
    const env = createEnv();
    env.addProject("p1", "One");
    env.addProject("p2", "Two", { archivedAt: ts });
    expect(() => env.groups.create({ name: "G", projectIds: ["nope"] })).toThrow();
    expect(() => env.groups.create({ name: "G", projectIds: ["p2"] })).toThrow(/archived/);
    const group = env.groups.create({ name: "G", projectIds: ["p1", "p1"] });
    expect(group.projectIds).toEqual(["p1"]);
    // A member archived later stays allowed (a rename must not fail on it), a new one is not.
    env.projects.archive("p1");
    expect(env.groups.update(group.id, { name: "Renamed" }).name).toBe("Renamed");
    expect(() => env.groups.update(group.id, { projectIds: ["p1", "p2"] })).toThrow(/archived/);
  });

  it("refuses to plan in a group with no projects", async () => {
    const env = createEnv();
    const group = env.groups.create({ name: "Empty", projectIds: [] });
    await expect(env.groups.plan(group.id, { brief: "Do it" })).rejects.toThrow(/no projects/);
    expect(env.groups.plans(group.id)).toEqual([]);
  });

  it("removing a project from a group deletes no work, sessions or history in it", async () => {
    const env = createEnv();
    env.addProject("p1", "One");
    env.addProject("p2", "Two");
    const group = env.groups.create({ name: "G", projectIds: ["p1", "p2"] });
    const plan = await env.groups.plan(group.id, { brief: "Do the thing" });
    const sessionId = plan.parts[0]?.sessionId;
    expect(sessionId).toBeTruthy();
    const before = env.store.headSeq();

    env.groups.update(group.id, { projectIds: ["p2"] });
    expect(env.groups.get(group.id).projectIds).toEqual(["p2"]);
    // The session and its history are still there, and the only new event is the group's own.
    expect(env.repo.get(sessionId as string).projectId).toBe("p1");
    expect(env.store.listAfter(before).map((e) => e.type)).toEqual(["projectGroup.saved"]);
    expect(env.groups.plans(group.id)).toHaveLength(1);
  });

  it("plans one brief into one tracked part per project", async () => {
    const env = createEnv();
    env.addProject("p1", "One");
    env.addProject("p2", "Two");
    env.addProject("p3", "Three");
    const group = env.groups.create({ name: "Client work", projectIds: ["p1", "p2", "p3"] });
    env.projects.archive("p3");

    const plan = await env.groups.plan(group.id, {
      brief: "Move every project to the new auth library",
      title: "Auth migration",
    });
    expect(plan.parts).toHaveLength(3);
    expect(plan.parts.map((p) => [p.projectId, p.start])).toEqual([
      ["p1", "started"],
      ["p2", "started"],
      ["p3", "skipped"],
    ]);
    expect(plan.parts[2]?.error).toBe("The project is archived");
    expect(env.starts).toHaveLength(2);
    for (const start of env.starts) {
      expect(start.input?.text).toBe("Move every project to the new auth library");
      expect(start.workKey).toBe(`group-plan:${plan.id}`);
      expect(start.title).toBe("Auth migration");
    }
    // Stored, and read back with its parts.
    expect(env.groups.plans(group.id)).toEqual([plan]);
    // Each part follows its session to the end.
    const first = plan.parts[0];
    if (!first?.sessionId) throw new Error("expected a started part");
    const session = env.repo.get(first.sessionId);
    expect(planPartState(first, session)).toBe("working");
    env.repo.update(session.id, (s) => ({ ...s, status: "completed" }));
    expect(planPartState(first, env.repo.get(session.id))).toBe("done");
  });

  it("records a queued, conflicted or failed part and carries on with the others", async () => {
    const env = createEnv();
    env.addProject("p1", "One");
    env.addProject("p2", "Two");
    env.addProject("p3", "Three");
    env.addProject("p4", "Four");
    const group = env.groups.create({ name: "G", projectIds: ["p1", "p2", "p3", "p4"] });
    env.script.push(
      () => ({ status: "queued", sessionId: "s-queued", behind: ["s-busy"] }),
      () => ({
        status: "conflict",
        existing: [
          {
            kind: "session",
            id: "s-busy",
            sessionId: "s-busy",
            projectId: "p2",
            startedBy: { kind: "user" },
            purpose: "Busy work",
            workKey: "request:busy",
            scope: { projectId: "p2" },
            progress: null,
            status: "running",
            startedAt: ts,
          },
        ],
      }),
      () => {
        throw new Error("Workspace limit reached");
      },
      (req) => {
        const id = randomUUID();
        env.repo.create(
          { ...sampleSession, id, projectId: req.projectId, workKey: req.workKey ?? "request:x" },
          { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] },
        );
        return { status: "started", sessionId: id };
      },
    );
    const plan = await env.groups.plan(group.id, { brief: "Same change everywhere" });
    expect(plan.parts.map((p) => p.start)).toEqual(["queued", "conflict", "failed", "started"]);
    expect(plan.parts[0]?.sessionId).toBe("s-queued");
    expect(plan.parts[1]?.error).toContain("s-busy");
    expect(plan.parts[2]?.error).toBe("Workspace limit reached");
    expect(plan.parts[3]?.sessionId).toBeTruthy();
  });

  it("matches the mock contract for an unknown group (404 on get/update/delete/plan, empty plans)", async () => {
    const env = createEnv();
    const missing = "g-does-not-exist";
    const notFound = { status: 404, code: "project_group_not_found" };

    expect(() => env.groups.get(missing)).toThrow(expect.objectContaining(notFound));
    expect(() => env.groups.update(missing, { name: "Renamed" })).toThrow(
      expect.objectContaining(notFound),
    );
    expect(() => env.groups.delete(missing)).toThrow(expect.objectContaining(notFound));
    await expect(env.groups.plan(missing, { brief: "Do the thing" })).rejects.toMatchObject(
      notFound,
    );

    // Like the mock: plans for an unknown group are an empty list (not a 404).
    expect(env.groups.plans(missing)).toEqual([]);
  });
});
