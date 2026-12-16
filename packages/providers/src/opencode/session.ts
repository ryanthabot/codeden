import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AutonomyLevel,
  ReasoningEffort,
  RuntimeResponse,
  SessionOptions,
  UserInput,
} from "@codeden/contracts";
import { type ProviderSession, ProviderSessionError, type SessionConfigChange } from "../adapter";
import { ApprovalBroker } from "../approvals";
import { AsyncQueue } from "../async-queue";
import type { ResolvedCommand } from "../util/exec";
import { type ApprovalDeps, handleForm, handlePermission } from "./approvals";
import { seg } from "./client";
import { OpenCodeCommands, type OpenCodeRoute, runCommand, withSkill } from "./commands";
import { mcpName, openCodeConfig, toPromptBody } from "./config";
import type { TurnOutcome } from "./errors";
import { endpointUnavailable } from "./errors";
import { noticeEvent, type SessionNotice, userMessageEvent } from "./items";
import { OpenCodeEventMapper } from "./mapper";
import { OpenCodePolicy } from "./policy";
import { readProjectConfig } from "./project-config";
import type { OcEvent, OcEventOf } from "./protocol";
import { OpenCodeServer } from "./server";
import { mcpServerNames, OpenCodeModelChoice, openOrResume } from "./session-open";

/** How long a session's server stays up after its last turn before it is closed (issue #4). */
export const OPENCODE_IDLE_CLOSE_MS = 5 * 60_000;

export interface OpenCodeSessionConfig {
  executable: ResolvedCommand;
  /** Directory of the env-guard plugin (`guardPluginDir()`); none in some tests. */
  pluginDir?: string;
  /** Reasoning efforts a model (CodeDen id) offers, from the model list. */
  modelEfforts?: (model: string) => readonly ReasoningEffort[] | undefined;
  /** Context window of a model (CodeDen id), from the model list. */
  contextWindow?: (model: string | undefined) => number | undefined;
  interruptTimeoutMs?: number;
  startTimeoutMs?: number;
  /** How long the server is kept after the last turn (tests shorten it); `0` keeps it. */
  idleTimeoutMs?: number;
}

/**
 * How many of OpenCode's own retries of the same model a turn allows when the provider's
 * endpoint is unavailable. After them the turn is stopped and failed as
 * `provider_unavailable`, so CodeDen can move the work to another model or provider instead
 * of retrying a dead endpoint forever.
 */
export const MAX_UPSTREAM_RETRIES = 3;

/**
 * An OpenCode session (§7.2): one private `opencode serve` per CodeDen session, and one
 * OpenCode session in it, created in the session's working directory. OpenCode keeps the
 * conversation in its own database, so after a crash or restart the next `send()` starts a
 * new server and continues the same OpenCode session (the resume token).
 */
export class OpenCodeSession implements ProviderSession {
  readonly events = new AsyncQueue<AgentEvent>();
  private readonly mapper: OpenCodeEventMapper;
  private readonly broker: ApprovalBroker;
  private readonly policy: OpenCodePolicy;
  /** The `/` commands and skills OpenCode lists for the worktree, and how input is routed. */
  private readonly commands: OpenCodeCommands;
  private server: OpenCodeServer | undefined;
  private starting: Promise<OpenCodeServer> | undefined;
  private stream: AbortController | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  /** Background shells (`shell.created`–`shell.exited`) still running on this server. */
  private readonly liveShells = new Set<string>();
  private closed = false;
  private turnPending = false;
  /** OpenCode's own retries of the current turn after an endpoint-unavailable error. */
  private upstreamRetries = { turnId: "", count: 0 };
  /** The model and effort, and a change queued for the next turn. */
  private readonly models: OpenCodeModelChoice;
  /** Worktree and MCP server names for labelling tool calls; names grow once `/api/mcp` answers. */
  private readonly toolCtx: { cwd: string; mcpServers: string[] };
  /** Instructions that could not be set on the session go in front of the next prompt. */
  private inlineInstructions: string | undefined;
  /** Warnings for the next turn; `shown` keeps one from repeating after a server restart. */
  private readonly notices = { pending: [] as SessionNotice[], shown: new Set<string>() };
  /** The prompt being sent: recorded as the user message of its turn once the turn starts. */
  private pendingInput: { turnId: string; input: UserInput } | undefined;

  constructor(
    private readonly opts: SessionOptions,
    private readonly config: OpenCodeSessionConfig,
  ) {
    const emit = (event: AgentEvent) => {
      if (event.type === "turn.started" && event.threadId === this.mapper.rootThreadId) {
        this.cancelIdleClose();
      }
      if (
        (event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.interrupted") &&
        event.threadId === this.mapper.rootThreadId
      ) {
        this.turnPending = false;
        this.armIdleClose();
      }
      this.events.push(event);
      // The turn opens (on OpenCode's execution event or once the prompt is queued, whichever
      // comes first): its user message comes before anything the agent does.
      const pending = this.pendingInput;
      if (event.type === "turn.started" && pending?.turnId === event.turnId) {
        this.pendingInput = undefined;
        this.events.push(userMessageEvent(event.threadId, event.turnId, pending.input));
      }
    };
    this.toolCtx = { cwd: opts.cwd, mcpServers: opts.mcpServers.map((s) => mcpName(s.name)) };
    this.mapper = new OpenCodeEventMapper({
      sessionId: opts.sessionId,
      emit,
      tools: this.toolCtx,
      contextWindow: (model) => config.contextWindow?.(model),
    });
    this.mapper.rootSession = opts.resumeToken;
    this.broker = new ApprovalBroker(emit);
    this.policy = new OpenCodePolicy(
      opts.autonomy,
      {
        cwd: opts.cwd,
        extraRoots: opts.additionalDirectories,
        ...(opts.codedenHome ? { codedenHome: opts.codedenHome } : {}),
        ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
        ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      },
      opts.readOnly ?? false,
    );
    this.models = new OpenCodeModelChoice(opts.model, opts.effort, config.modelEfforts);
    this.commands = new OpenCodeCommands(opts.cwd, (commands) =>
      this.events.push({ type: "session.updated", commands }),
    );
  }

  /** Start the server and open (or resume) the OpenCode session. */
  async start(): Promise<void> {
    this.events.push({ type: "thread.started", thread: { id: this.mapper.rootThreadId } });
    await this.ensureServer();
  }

  resumeToken(): string | undefined {
    return this.mapper.rootSession;
  }

  /** Model/effort for the next turn on; OpenCode switches the session's model. */
  async configure(change: SessionConfigChange): Promise<void> {
    this.models.queue(change);
  }

  /** Applies from the next permission request, inside a running turn too (`liveAutonomy`). */
  async setAutonomy(level: AutonomyLevel): Promise<void> {
    this.policy.setAutonomy(level);
  }

  async send(input: UserInput): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    this.cancelIdleClose();
    const turnId = `turn-${randomUUID()}`;
    try {
      const server = await this.ensureServer();
      await this.applyModelChange(server);
      const route = await this.commands.resolve(input.text, server.client);
      this.mapper.pendingTurnId = turnId;
      this.pendingInput = { turnId, input };
      const refused = await this.dispatch(server, input, route);
      this.mapper.beginTurn(turnId);
      if (refused) this.mapper.endTurn(refused);
      else this.flushNotice();
    } catch (error) {
      if (this.mapper.pendingTurnId === turnId) this.mapper.pendingTurnId = undefined;
      if (this.pendingInput?.turnId === turnId) this.pendingInput = undefined;
      if (this.mapper.currentTurnId === turnId) {
        this.mapper.endTurn({ type: "failed", message: errorMessage(error), code: "send_failed" });
      }
      this.turnPending = false;
      this.armIdleClose();
      throw error;
    }
  }

  /**
   * Compact the session now (`POST /api/session/:id/compact`): OpenCode queues a compaction and
   * runs it as an execution of its own, which opens and ends the turn like a prompt's, with its
   * `session.compaction.*` events as the notices. No user message.
   */
  async compact(): Promise<void> {
    if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
    if (this.turnPending || this.mapper.currentTurnId) {
      throw new ProviderSessionError("turn_running", "A turn is already running");
    }
    this.turnPending = true;
    this.cancelIdleClose();
    const turnId = `turn-${randomUUID()}`;
    try {
      const server = await this.ensureServer();
      this.mapper.pendingTurnId = turnId;
      await server.client.post(`/api/session/${seg(this.sessionId())}/compact`, {});
      this.mapper.beginTurn(turnId);
      this.flushNotice();
    } catch (error) {
      if (this.mapper.pendingTurnId === turnId) this.mapper.pendingTurnId = undefined;
      if (this.mapper.currentTurnId === turnId) {
        this.mapper.endTurn({
          type: "failed",
          message: errorMessage(error),
          code: "compact_failed",
        });
      }
      this.turnPending = false;
      this.armIdleClose();
      throw error;
    }
  }

  /** Delivered at the next step boundary of the running turn (`delivery: "steer"`). */
  async steer(input: UserInput): Promise<void> {
    const server = this.server;
    const turnId = this.mapper.currentTurnId;
    if (!turnId || !server || server.exited) {
      throw new ProviderSessionError("no_turn", "No turn is running");
    }
    await server.client.post(
      `/api/session/${seg(this.sessionId())}/prompt`,
      toPromptBody(input, "steer"),
    );
    this.events.push(userMessageEvent(this.mapper.rootThreadId, turnId, input));
  }

  async interrupt(): Promise<void> {
    const turnId = this.mapper.currentTurnId;
    const server = this.server;
    if (!turnId || !server) return;
    this.broker.cancelAll();
    try {
      await server.client.post(`/api/session/${seg(this.sessionId())}/interrupt`);
    } catch {
      // Server gone or the turn already over; the timeout below closes the turn.
    }
    setTimeout(() => {
      if (this.mapper.currentTurnId === turnId) this.mapper.endTurn({ type: "interrupted" });
    }, this.config.interruptTimeoutMs ?? 10_000).unref();
  }

  async respond(requestId: string, response: RuntimeResponse): Promise<void> {
    this.broker.respond(requestId, response);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelIdleClose();
    this.broker.cancelAll();
    this.mapper.endTurn({ type: "interrupted" });
    this.events.close();
    this.stream?.abort();
    await this.server?.close();
  }

  // ---------------------------------------------------------------- internals

  /**
   * Send the input by its route (§13): `/<name>` runs a command OpenCode listed, or attaches a
   * skill it listed; anything else is a prompt. A command OpenCode refuses comes back as the
   * turn's failure. Instructions not yet given wait for the next prompt (a command's text is
   * its arguments).
   */
  private async dispatch(
    server: OpenCodeServer,
    input: UserInput,
    route: OpenCodeRoute,
  ): Promise<TurnOutcome | undefined> {
    const path = `/api/session/${seg(this.sessionId())}`;
    if (route.type === "command") return runCommand(server.client, path, route, input);
    const body = toPromptBody(this.withInstructions(input));
    const moved = body.text.length - input.text.length;
    await server.client.post(`${path}/prompt`, withSkill(body, route, moved));
    return undefined;
  }

  private sessionId(): string {
    const id = this.mapper.rootSession;
    if (!id) throw new ProviderSessionError("not_started", "OpenCode session is not started");
    return id;
  }

  private ensureServer(): Promise<OpenCodeServer> {
    if (this.server && !this.server.exited) return Promise.resolve(this.server);
    this.starting ??= this.boot().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async boot(): Promise<OpenCodeServer> {
    // A new server has none of the old one's background shells.
    this.liveShells.clear();
    // The project's own config that the worktree lacks (git doesn't track it there), #643.
    const project = this.opts.projectDir
      ? readProjectConfig(this.opts.projectDir, { skipIn: this.opts.cwd })
      : undefined;
    for (const message of project?.warnings ?? []) this.notice("project_config_skipped", message);
    const server = await OpenCodeServer.start(this.config.executable, {
      cwd: this.opts.cwd,
      ...(this.opts.env ? { env: this.opts.env } : {}),
      config: openCodeConfig({
        mcpServers: this.opts.mcpServers,
        ...(this.config.pluginDir ? { pluginDir: this.config.pluginDir } : {}),
      }),
      ...(project?.config ? { projectConfig: project.config } : {}),
      ...(this.config.startTimeoutMs ? { startTimeoutMs: this.config.startTimeoutMs } : {}),
    });
    try {
      if (this.closed) throw new ProviderSessionError("closed", "Session is closed");
      this.server = server;
      server.onExit((code, stderr) => this.onExit(server, code, stderr));
      this.stream?.abort();
      const stream = new AbortController();
      this.stream = stream;
      await server.client.subscribe(
        (event) => this.onEvent(event),
        stream.signal,
        () => {
          // The event stream ended while the server runs: without events nothing can be
          // followed, so stop the server; the next send starts a new one and resumes.
          if (!this.closed && this.server === server) void server.close();
        },
      );
      await this.openSession(server);
      void this.loadMcpNames(server);
      void this.commands.refresh(server.client);
      // Idle from here until its first turn starts (or the next one ends).
      this.armIdleClose();
      return server;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  /**
   * Resume the OpenCode session when there is one, else create it (`session-open.ts`). CodeDen's
   * role prompt is a session instruction, else it goes in front of the first prompt.
   */
  private async openSession(server: OpenCodeServer): Promise<void> {
    const opened = await openOrResume({
      client: server.client,
      resumeId: this.mapper.rootSession,
      directory: this.opts.cwd,
      models: this.models,
      systemPrompt: this.opts.systemPrompt,
      adopt: (id) => {
        this.mapper.rootSession = id;
      },
    });
    if (opened.notice) this.notice("resume_failed", opened.notice);
    if (opened.inlineInstructions) this.inlineInstructions = opened.inlineInstructions;
    this.mapper.currentModel = opened.model;
    this.events.push({
      type: "session.updated",
      resumeToken: opened.id,
      ...(opened.model ? { model: opened.model } : {}),
    });
  }

  private withInstructions(input: UserInput): UserInput {
    const text = this.inlineInstructions;
    if (!text) return input;
    this.inlineInstructions = undefined;
    return { ...input, text: `<instructions>\n${text}\n</instructions>\n\n${input.text}` };
  }

  /** Apply a `configure()` change: the session switches model (and variant) for good. */
  private async applyModelChange(server: OpenCodeServer): Promise<void> {
    const ref = await this.models.takeChange(server.client);
    if (!ref) return;
    await server.client.post(`/api/session/${seg(this.sessionId())}/model`, { model: ref });
  }

  /** MCP servers the session can see, so their tools render as MCP calls. */
  private async loadMcpNames(server: OpenCodeServer): Promise<void> {
    const names = await mcpServerNames(server.client);
    this.toolCtx.mcpServers = [...new Set([...this.toolCtx.mcpServers, ...names.map(mcpName)])];
  }

  private deps(): ApprovalDeps {
    return {
      client: () => this.server?.client,
      broker: this.broker,
      policy: this.policy,
      mapper: this.mapper,
      cwd: this.opts.cwd,
    };
  }

  private onEvent(event: OcEvent): void {
    if (event.type === "shell.created") {
      this.liveShells.add(event.data.info.id);
      return;
    }
    if (event.type === "shell.exited") {
      this.liveShells.delete(event.data.id);
      return;
    }
    if (event.type === "permission.asked") {
      void handlePermission(event.data, this.deps());
      return;
    }
    if (event.type === "form.created") {
      void handleForm(event.data.form, this.deps());
      return;
    }
    if (event.type === "command.updated" || event.type === "skill.updated") {
      if (this.server) this.commands.updated(this.server.client);
      return;
    }
    this.mapper.handle(event);
    if (event.type === "session.retry.scheduled") this.onUpstreamRetry(event);
  }

  /**
   * Bound OpenCode's own retries of a dead endpoint: it keeps retrying the same model, so
   * after `MAX_UPSTREAM_RETRIES` the turn is interrupted and failed as `provider_unavailable`.
   * The server then moves the work to another model or provider instead of retrying forever.
   */
  private onUpstreamRetry(event: OcEventOf<"session.retry.scheduled">): void {
    if (!endpointUnavailable(event.data.error)) return;
    const turnId = this.mapper.currentTurnId;
    if (!turnId) return;
    if (this.upstreamRetries.turnId !== turnId) this.upstreamRetries = { turnId, count: 0 };
    this.upstreamRetries.count += 1;
    if (this.upstreamRetries.count <= MAX_UPSTREAM_RETRIES) return;
    this.upstreamRetries = { turnId: "", count: 0 };
    const message = event.data.error.message || "The provider endpoint is unavailable";
    void this.server?.client
      .post(`/api/session/${seg(this.sessionId())}/interrupt`)
      .catch(() => undefined);
    this.mapper.endTurn({
      type: "failed",
      code: "provider_unavailable",
      kind: "provider_unavailable",
      message: `${message} (stopped after ${MAX_UPSTREAM_RETRIES} retries of the same model)`,
    });
  }

  /** A warning for the next turn, once per session for a given message. */
  private notice(code: string, message: string): void {
    if (this.notices.shown.has(message)) return;
    this.notices.shown.add(message);
    this.notices.pending.push({ code, message });
  }

  private flushNotice(): void {
    const turnId = this.mapper.currentTurnId;
    if (!turnId) return;
    for (const notice of this.notices.pending.splice(0)) {
      this.events.push(noticeEvent(this.mapper.rootThreadId, turnId, notice));
    }
  }

  // ------------------------------------------------------------- idle close

  /** Whether closing the server now would cut off work (a turn, a starting server, an open
   * approval or question, a running background shell, or items still in progress). */
  private get busy(): boolean {
    return (
      this.closed ||
      !!this.starting ||
      this.turnPending ||
      !!this.mapper.currentTurnId ||
      this.broker.size > 0 ||
      this.liveShells.size > 0 ||
      this.mapper.hasOpenWork
    );
  }

  /** (Re)start the idle countdown; a no-op without a live server (`0` keeps it for ever). */
  private armIdleClose(): void {
    this.cancelIdleClose();
    if (this.closed || !this.server || this.server.exited) return;
    const ms = this.config.idleTimeoutMs ?? OPENCODE_IDLE_CLOSE_MS;
    if (ms <= 0) return;
    const timer = setTimeout(() => {
      this.idleTimer = undefined;
      void this.closeIdleServer();
    }, ms);
    timer.unref();
    this.idleTimer = timer;
  }

  private cancelIdleClose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /**
   * Close the server after an idle spell. The resume token is already known (it is set when the
   * OpenCode session opens, and reported in `session.updated`), so the next `send()` starts a
   * new server and resumes the same session — history, model and permissions included. Detaching
   * the server first keeps its exit from being read as a crash; closing it ends its stdin, so it
   * (and its MCP children) never outlive the close even if this process then dies.
   */
  private async closeIdleServer(): Promise<void> {
    if (this.busy) {
      // Work started without going through send() (a late execution, a background shell):
      // check again after another spell instead of closing underneath it.
      this.armIdleClose();
      return;
    }
    const server = this.server;
    if (!server || server.exited || !this.mapper.rootSession) return;
    this.server = undefined;
    this.liveShells.clear();
    this.stream?.abort();
    this.stream = undefined;
    await server.close();
  }

  private onExit(server: OpenCodeServer, code: number | null, stderr: string): void {
    if (this.closed || server !== this.server) return;
    this.cancelIdleClose();
    this.liveShells.clear();
    this.stream?.abort();
    this.broker.cancelAll();
    this.mapper.endTurn({
      type: "failed",
      code: "provider_exited",
      // The next message starts a new server and resumes the session.
      kind: "transient",
      message: `opencode serve exited (code ${code ?? "unknown"})`,
      ...(stderr ? { detail: stderr.slice(-2000) } : {}),
    });
    this.turnPending = false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
