/**
 * Native Pi runtime adapter.
 *
 * One `AgentSession` per turn, created from the conversation's native Pi
 * session, with one freshly discovered resource generation per turn. Unlike the
 * explicit adapter (`pi.ts`), this one does not build an `Agent` with a
 * gateway-owned system prompt: it uses Pi's own discovery, tools, settings and
 * prompt assembly for an explicit `cwd` and `agentDir`, plus the built-in
 * extensions the CLI loads and the SDK does not. The gateway therefore sees the
 * same agent a person gets in that directory, including AGENTS.md, skills,
 * prompt templates, extensions and MCP servers.
 *
 * Measured facts shape this file:
 *
 * - `createAgentSession` has no `beforeToolCall` option. `AgentSession` installs
 *   that hook itself and drives it from extension `tool_call` handlers, so the
 *   client-owned tools are blocked by one inline extension registered through
 *   the resource loader. A blocked call is reported to the client and never runs
 *   here; `terminate` stops the loop before the follow-up provider request.
 * - A native session persists every finalized message Pi produced. A failed or
 *   aborted turn is therefore omitted from the projected context with Pi's own
 *   `appendContextEdit` mechanism, or a client retry would append a second copy
 *   of the same request.
 * - `AgentSession` has no public "continue from tool results" entry point. A
 *   resumed native session continues through `agent.continue()`, which skips the
 *   session's prompt preparation — including the system-prompt entry. A native
 *   session is therefore only ever continued after a real prompt turn created
 *   that entry; a conversation that has no session yet and whose request ends in
 *   tool results is refused instead of running without a policy. The same
 *   property keeps an open client call in the prompt it was asked with.
 * - Sessions from one loader share its extension runtime, and disposal invalidates
 *   it. Hence one loader generation per session, which is also what makes changed
 *   files visible on the next turn. `dispose()` alone emits no `session_shutdown`,
 *   so teardown aborts, emits it and then disposes — otherwise MCP servers and
 *   their pipes outlive the turn.
 */
import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AssistantMessage, Model, SimpleStreamOptions, ToolCall, ToolChoice } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  CONFIG_DIR_NAME,
  DefaultResourceLoader,
  type ExtensionFactory,
  type McpExtensionOptions,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  defineTool,
} from "@earendil-works/pi-coding-agent";
import type { AgentRuntime } from "../runtime.ts";
import type {
  ClientToolCall,
  ClientToolDefinition,
  ConversationReference,
  ConversationScope,
  ConversationStart,
  RuntimeConversation,
  RuntimeEvent,
  RuntimeInput,
  RuntimeMessage,
  RuntimeToolChoice,
} from "../runtime.ts";
import { EventQueue } from "./pi-events.ts";
import { emptyUsageParts, toGatewayUsage, toPiMessages, toPromptText, withoutUnansweredTail } from "./pi-mapping.ts";
import {
  type ConversationState,
  type PendingToolCall,
  branchAlreadyAnswered,
  findAssistantEntry,
  findPendingConversations,
  hasNativeSession,
  loadConversationState,
  persistSidecar,
  resetConversation,
} from "./pi-session-store.ts";

/** What the model is told when a client-owned tool is blocked on the server. */
const CLIENT_TOOL_REASON = "client-owned tool forwarded to the caller";
const DEFAULT_MAX_STEPS = 8;
/** Default bound for MCP servers to register their tools; Pi's own prompt wait uses the same value. */
const MCP_READY_TIMEOUT_MS = 10_000;
/** Poll interval of that wait; two stable samples count as settled. */
const MCP_READY_POLL_MS = 25;
/** Tighter bound for the advisory snapshot on the request path; the turn waits the full value. */
const PROBE_MCP_TIMEOUT_MS = 1_500;

/**
 * The slice of `AgentSession` this module needs for binding and introspection.
 *
 * `createAgentSession` returns the real class, but the probe and a turn session
 * are only ever used through these members, which keeps the helper signatures
 * honest about that.
 */
interface AgentSessionLike {
  readonly agent: AgentSession["agent"];
  readonly extensionRunner: AgentSession["extensionRunner"];
  getAllTools(): ReturnType<AgentSession["getAllTools"]>;
  bindExtensions(bindings: Parameters<AgentSession["bindExtensions"]>[0]): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
}

/** The loader options a deployment may vary without replacing Pi's discovery. */
type ResourceLoaderOptions = NonNullable<ConstructorParameters<typeof DefaultResourceLoader>[0]>;
export type PiNativeLoaderOptions = Omit<
  ResourceLoaderOptions,
  | "cwd"
  | "agentDir"
  | "extensionFactories"
  | "appendSystemPrompt"
  | "appendSystemPromptOverride"
  | "systemPrompt"
  | "systemPromptOverride"
>;

export interface PiNativeRuntimeOptions {
  /**
   * Working directory of the native session: project discovery, context files
   * and every built-in tool path are resolved against it.
   */
  cwd: string;
  /** Pi's global configuration directory for that user, e.g. `~/.pi/agent`. */
  agentDir: string;
  /**
   * Gateway-owned store for native sessions and routing metadata. It must live
   * outside `cwd`: the workspace is the deployment's knowledge, not a
   * conversation database.
   */
  storeDir: string;
  /**
   * Logical model resolved by the deployment.
   *
   * Absent means Pi's own selection: the `defaultProvider`/`defaultModel` in the
   * settings and the credentials of the agent directory decide, exactly like the
   * CLI does. The resolved model is then used for every turn of this runtime.
   */
  model?: Model<any>;
  /**
   * Canonical Pi model/auth runtime; absent means one is built from `agentDir`
   * exactly as Pi would build it (`auth.json`, `models.json`).
   *
   * The adapter always holds one because per-turn sampling is injected through
   * it: that keeps Pi's own `markRuntimeStreamFunction` marking on the agent's
   * stream function intact, which a wrapper around `agent.streamFunction` would
   * silently discard.
   */
  modelRuntime?: ModelRuntime;
  /**
   * Server-side context appended below Pi's own prompt.
   *
   * This is the deployment's node explanation for a client. It is appended
   * through `appendSystemPromptOverride`, so the discovered prompt stays the
   * base and can never be replaced from here.
   */
  appendSystemPrompt?: string[];
  /**
   * Discovery options that stay generic: extra skill/prompt/extension paths,
   * an explicit settings manager, and so on. Loading order, extensions supplied
   * by this adapter and the system prompt are not part of it.
   */
  loaderOptions?: PiNativeLoaderOptions;
  /**
   * Extension factories of the deployment, loaded after Pi's built-ins and after
   * this adapter's client-tool guard.
   *
   * They can add handlers and tools, but they cannot displace the guard: it is
   * registered first, so a `tool_call` that belongs to the client is blocked
   * before any deployment handler sees it.
   */
  extensionFactories?: ExtensionFactory[];
  /**
   * Options for Pi's built-in MCP extension, e.g. an injected transport in a test.
   * The servers themselves come from `mcp.json` in the agent directory and, in a
   * trusted project, from `.pi/mcp.json` — exactly like the CLI.
   */
  mcpOptions?: McpExtensionOptions;
  /**
   * Provider requests allowed per turn, including Pi's own repair rounds.
   * Default: 8.
   */
  maxSteps?: number;
  /**
   * How long a turn waits for configured MCP servers to register their tools
   * before it fails. Default: 10000 ms, and Pi's own first-prompt wait is set to
   * the same value so the two bounds cannot stack. `0` disables the wait.
   */
  mcpReadyTimeoutMs?: number;
  /**
   * Whether a configured MCP server must contribute at least one tool before a
   * turn runs. Default: `true`, because a gateway that promises the deployment's
   * agent should not quietly run without its tools. Set `false` when every server
   * is deliberately unreachable (`exposure: "hidden"`), which registers none.
   */
  mcpToolsRequired?: boolean;
  /**
   * Where server-side extension problems go: a start failure or a teardown error.
   *
   * A deployed gateway should log these. They never reach a client, and a turn
   * that could not start its extensions fails instead of running without them.
   */
  onDiagnostic?: (event: { kind: "extension_start" | "teardown"; detail: string }) => void;
}

function nonEmpty(value: string, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Pi native runtime option "${name}" must be a non-empty path.`);
  }
  return resolve(value);
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path.length === 0 || (!path.startsWith("..") && !isAbsolute(path));
}

/** Pi's neutral tool selection; a forced tool has no native mapping. */
function toPiToolChoice(choice: RuntimeToolChoice): ToolChoice {
  if (choice === "auto" || choice === "none") return choice;
  throw new Error(`unsupported tool choice ${JSON.stringify(choice)}`);
}

function schemaOf(tool: ClientToolDefinition): object {
  const parameters = tool.parameters;
  return typeof parameters === "object" && parameters !== null ? parameters : { type: "object", properties: {} };
}

/**
 * A client tool the native session may declare, but must never execute.
 *
 * `execute` stays unreachable because the inline guard blocks every call with
 * this name before Pi runs it. It throws instead of returning a result so a
 * broken guard fails loudly rather than pretending the server answered.
 */
function toClientTool(tool: ClientToolDefinition) {
  return defineTool({
    name: tool.name,
    label: tool.name,
    description: tool.description ?? "",
    // The client supplies JSON Schema, not a TypeBox schema; Pi declares it as-is.
    parameters: schemaOf(tool) as unknown as Parameters<typeof defineTool>[0]["parameters"],
    async execute() {
      throw new Error(`client tool ${tool.name} must never run on the server`);
    },
  });
}

interface ProbeResult {
  model: Model<any>;
  toolNames: ReadonlySet<string>;
}

export function createPiNativeRuntime(options: PiNativeRuntimeOptions): AgentRuntime {
  const cwd = nonEmpty(options.cwd, "cwd");
  const agentDir = nonEmpty(options.agentDir, "agentDir");
  const storeDir = nonEmpty(options.storeDir, "storeDir");
  if (isInside(cwd, storeDir) || isInside(storeDir, cwd)) {
    throw new Error("Pi native runtime option \"storeDir\" must not overlap \"cwd\".");
  }

  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error("maxSteps must be a positive integer");

  const mcpReadyTimeoutMs = options.mcpReadyTimeoutMs ?? MCP_READY_TIMEOUT_MS;
  if (!Number.isInteger(mcpReadyTimeoutMs) || mcpReadyTimeoutMs < 0) {
    throw new Error("mcpReadyTimeoutMs must be a non-negative integer");
  }
  const mcpToolsRequired = options.mcpToolsRequired ?? true;

  const appendix = options.appendSystemPrompt ?? [];
  for (const entry of appendix) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error("\"appendSystemPrompt\" entries must be non-empty strings.");
    }
  }

  const settingsManager = options.loaderOptions?.settingsManager ?? SettingsManager.create(cwd, agentDir);
  /**
   * Client-owned tool names of the runs currently in flight, per native session.
   *
   * The guard is registered once on the loader, so it cannot close over one
   * turn's tools: two conversations may run at the same time on one runtime. The
   * handler resolves the set through the session it is called for.
   */
  const clientToolsBySession = new Map<string, ReadonlySet<string>>();
  const conversations = new Map<string, RuntimeConversation>();

  /** The model Pi resolved, kept for the runtime's lifetime. */
  let modelPromise: Promise<Model<any>> | undefined;
  let modelRuntimePromise: Promise<ModelRuntime> | undefined;
  /** The last registry snapshot the request path refused collisions against. */
  let reservedNames: ReadonlySet<string> | undefined;
  /** Coalesces concurrent cold callers onto one probe session. */
  let inflightProbe: Promise<ProbeResult> | undefined;
  /** Serializes `DefaultResourceLoader.reload()` calls: they share one settings manager. */
  let reloadChain: Promise<unknown> = Promise.resolve();

  /**
   * A fresh loader generation for exactly one session.
   *
   * Measured against Pi 1.7.0: sessions created from one loader share its
   * extension runtime, and `AgentSession.dispose()` invalidates that runtime. A
   * second session from the same generation then fails in `session_start` — the
   * MCP extension keeps per-extension state whose context is the disposed one.
   * One generation per session therefore, which is also what makes a changed
   * `AGENTS.md`, skill or extension file visible on the next turn without a
   * process restart.
   *
   * The Pi built-ins the CLI loads and an SDK session does not are added here:
   * `codemode` and `tool_search` stay registered inactive, exactly like in the
   * CLI, so activation remains the deployment's `defaultTools` decision. MCP
   * reads `mcp.json` and connects on `session_start`.
   */
  function createLoader(): Promise<DefaultResourceLoader> {
    const created = new DefaultResourceLoader({
      ...options.loaderOptions,
      cwd,
      agentDir,
      extensionFactories: [
        // First: nothing a deployment adds can run a client-owned tool.
        (pi) => {
          pi.on("tool_call", (event, ctx) => {
            const owned = clientToolsBySession.get(ctx.sessionManager.getSessionId());
            if (!owned?.has(event.toolName)) return undefined;
            return { block: true, reason: CLIENT_TOOL_REASON, terminate: true };
          });
        },
        createCodemodeExtension(),
        createToolSearchExtension(),
        createMcpExtension({
          startupWaitMs: mcpReadyTimeoutMs,
          ...options.mcpOptions,
        }),
        ...(options.extensionFactories ?? []),
      ],
      ...(appendix.length === 0
        ? {}
        : { appendSystemPromptOverride: (base: string[]) => [...base, ...appendix] }),
    });

    const reloaded = reloadChain.then(
      () => created.reload(),
      () => created.reload(),
    );
    reloadChain = reloaded.then(
      () => undefined,
      () => undefined,
    );

    return reloaded.then(() => {
      const failures = created.getExtensions().errors;
      if (failures.length > 0) {
        // A half-loaded extension set is not a working agent, and the first one
        // names what is wrong. It stays server-side: the gateway never forwards
        // an adapter error message to a client.
        const first = failures[0];
        throw new Error(
          `Pi loaded ${failures.length} extension(s) with errors: ${first?.path ?? "unknown"}: ${first?.error ?? ""}`,
        );
      }
      return created;
    });
  }

  /**
   * Binds the session's extensions, which is what emits `session_start`.
   *
   * That event is where Pi's MCP extension starts connecting its servers, so a
   * session that is never bound has no MCP tools at all. An extension that fails
   * during the start event is reported here instead of leaving a silently
   * reduced agent: the deployment gets an error, not an empty success.
   */
  async function bind(session: AgentSessionLike): Promise<void> {
    const failures: Array<{ extensionPath?: string; event?: string; error: string }> = [];
    await session.bindExtensions({
      onError: (error) => {
        failures.push(error);
      },
    });
    if (failures.length > 0) {
      const first = failures[0];
      const detail =
        `${failures.length} error(s) at session start: ` +
        `${first?.extensionPath ?? "unknown"}/${first?.event ?? "?"}: ${first?.error ?? ""}`;
      // Server-side detail on purpose: this never leaves the process as a client
      // message, and a deployment needs to know which extension failed.
      options.onDiagnostic?.({ kind: "extension_start", detail });
      throw new Error(`Pi extensions reported ${detail}`);
    }
  }

  /**
   * Ends a session the way Pi's own session runtime does.
   *
   * Measured against Pi 1.7.0: `AgentSession.dispose()` alone emits no
   * `session_shutdown`, and the MCP extension hangs its connections off exactly
   * that event. Disposing without it leaves stdio servers and their pipes alive,
   * so a per-turn session would leak one server per turn. The order (abort, emit,
   * dispose) is the one `AgentSessionRuntime.teardownCurrent` uses.
   */
  async function teardown(session: AgentSessionLike): Promise<string[]> {
    const failures: string[] = [];
    try {
      await session.abort();
    } catch (error) {
      failures.push(`abort: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } catch (error) {
      failures.push(`session_shutdown: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      session.dispose();
    } catch (error) {
      failures.push(`dispose: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const failure of failures) {
      // Server-side only: a deployment can log this, a client never sees it.
      options.onDiagnostic?.({ kind: "teardown", detail: failure });
    }
    return failures;
  }

  /**
   * Adds teardown failures to a start failure.
   *
   * The message stays server-side: the gateway answers a client with its generic
   * internal error and never forwards an adapter message. Without this, a turn
   * that failed to start *and* could not clean up would look like a start failure
   * only.
   */
  function withTeardownDetail(error: unknown, failures: string[]): Error {
    const base = error instanceof Error ? error.message : String(error);
    const detail = failures.length === 0 ? "" : `; teardown also failed: ${failures.join("; ")}`;
    for (const failure of failures) {
      options.onDiagnostic?.({ kind: "teardown", detail: failure });
    }
    return new Error(`${base}${detail}`);
  }

  /**
   * Waits for configured MCP servers to finish registering their tools.
   *
   * Pi exposes no public readiness signal: the MCP extension starts connections
   * in the background on `session_start`, waits for `direct` servers only inside
   * its own `before_agent_start`, and reports connection problems through its UI
   * context. This helper is therefore bounded by the same value the adapter hands
   * that extension as `startupWaitMs`, and it treats the tool registry as settled
   * once it stopped changing for two polls.
   *
   * The probe uses it best-effort, so a slow server cannot fail a request before
   * any work happens; a turn uses it strictly, so a configured server that never
   * becomes ready fails the turn (`mcp_not_ready`) instead of quietly shrinking
   * the agent. Nothing waits without a bound.
   */
  async function awaitMcpTools(session: AgentSessionLike, budgetMs: number, strict: boolean): Promise<boolean> {
    if (!mcpPossible() || budgetMs === 0) return true;
    const deadline = Date.now() + budgetMs;
    let previous = -1;
    let stable = 0;
    while (Date.now() < deadline) {
      const tools = session.getAllTools();
      const count = tools.length;
      const mcpTools = tools.filter((tool) => tool.sourceInfo?.source !== "sdk" && tool.name.startsWith("mcp__")).length;
      stable = count === previous ? stable + 1 : 0;
      // Settled: the registry stopped changing. A strict turn additionally
      // requires that the configured servers actually contributed a tool, so a
      // server that never answers cannot pass as "nothing to wait for".
      if (stable >= 2 && (mcpTools > 0 || !strict || !mcpToolsRequired)) return true;
      previous = count;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, MCP_READY_POLL_MS);
      });
    }
    return false;
  }

  /** Whether any documented MCP configuration exists; avoids paying the wait for nothing. */
  function mcpPossible(): boolean {
    if (options.mcpOptions?.loadConfig !== undefined) return true;
    return existsSync(join(agentDir, "mcp.json")) || existsSync(join(cwd, CONFIG_DIR_NAME, "mcp.json"));
  }

  /**
   * The deployment's own tool registry and effective model, resolved once.
   *
   * Both come from a session without client tools, so neither depends on the
   * request that happens to arrive first. The tool names are the *registered*
   * definitions, not the active ones: an inactive `grep` is still a name the
   * deployment owns, and a client tool that took it would shadow it the moment a
   * later turn activates it. Reserving every registered name is therefore
   * deliberately conservative.
   *
   * Measured against Pi 1.7.0: a custom tool that reuses a registered name
   * silently replaces it. Reading the names here is what lets a colliding client
   * tool be refused instead of deciding which owner was meant.
   */
  function probe(): Promise<ProbeResult> {
    inflightProbe ??= runProbe().finally(() => {
      inflightProbe = undefined;
    });
    return inflightProbe;
  }

  function runProbe(): Promise<ProbeResult> {
    return (async () => {
      const resourceLoader = await createLoader();
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager,
        resourceLoader,
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
      });
      try {
        // MCP registers its tools after `session_start`, so the probe binds like a
        // real turn; without this the reserved names would silently omit them.
        await bind(session);
        // Best effort and deliberately shorter than a turn's bound: this snapshot
        // only feeds the advisory pre-runtime check, and a slow server must not
        // stall every request. The turn is authoritative below.
        await awaitMcpTools(session, Math.min(mcpReadyTimeoutMs, PROBE_MCP_TIMEOUT_MS), false);
        // With no explicit model, Pi resolved one from the settings and the
        // agent directory's credentials. That choice is used for every turn.
        const model = options.model ?? session.model;
        if (model === undefined) {
          throw new Error(
            "The Pi native session resolved no model. Configure a provider and model in the agent directory's settings.",
          );
        }
        return {
          model,
          toolNames: new Set(
            session
              .getAllTools()
              .filter((tool) => tool.sourceInfo?.source !== "sdk")
              .map((tool) => tool.name),
          ),
        };
      } finally {
        await teardown(session);
      }
    })();
  }

  function modelRuntime(): Promise<ModelRuntime> {
    if (options.modelRuntime !== undefined) return Promise.resolve(options.modelRuntime);
    modelRuntimePromise ??= ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
    });
    return modelRuntimePromise;
  }

  /**
   * The runtime for one turn, with the client's sampling limits applied.
   *
   * A proxy rather than a wrapped stream function: `createAgentSession` marks the
   * function it installs with the runtime it was given, and AgentSession checks
   * that marking before it prepares auth for summaries. Wrapping the function
   * afterwards broke that link; fronting the runtime keeps it.
   */
  function withSampling(runtime: ModelRuntime, sampling: Partial<SimpleStreamOptions>): ModelRuntime {
    if (Object.keys(sampling).length === 0) return runtime;
    return new Proxy(runtime, {
      get(target, property) {
        if (property === "streamSimple") {
          return (model: Model<any>, context: Parameters<ModelRuntime["streamSimple"]>[1], options?: SimpleStreamOptions) =>
            target.streamSimple(model, context, { ...options, ...sampling });
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  /** The model every turn uses: an explicit one, or what Pi resolved once. */
  function model(): Promise<Model<any>> {
    if (options.model !== undefined) return Promise.resolve(options.model);
    modelPromise ??= probe().then((result) => result.model);
    return modelPromise;
  }

  /** The registered names the request path reserves, refreshed by every turn. */
  async function reserved(): Promise<ReadonlySet<string>> {
    if (reservedNames === undefined) reservedNames = (await probe()).toolNames;
    return reservedNames;
  }

  function openSession(state: ConversationState): SessionManager {
    if (state.manager) return state.manager;
    const file = state.sidecar.sessionFile;
    if (file !== undefined && existsSync(file)) {
      state.manager = SessionManager.open(file, state.sessionDir);
      return state.manager;
    }
    mkdirSync(state.sessionDir, { recursive: true });
    state.manager = SessionManager.create(cwd, state.sessionDir);
    return state.manager;
  }

  function conversationFor(reference: ConversationReference & { scope?: ConversationScope }): RuntimeConversation {
    const existing = conversations.get(reference.conversationId);
    if (existing) return existing;

    const state = loadConversationState(storeDir, reference.conversationId, reference.scope);

    const created: RuntimeConversation = {
      reference,
      run: (input, signal) => run(input, signal, state),
      pendingToolCalls: async () => {
        if (state.sidecar.pendingToolCalls.length === 0) return [];
        const manager = openSession(state);
        const ids = state.sidecar.pendingToolCalls.map((call) => call.id);
        if (findAssistantEntry(manager, ids) === undefined) return [];
        return state.sidecar.pendingToolCalls.map(
          ({ id, name, arguments: args }): ClientToolCall => ({ id, name, arguments: args }),
        );
      },
      async dispose() {
        conversations.delete(reference.conversationId);
      },
    };
    conversations.set(reference.conversationId, created);
    return created;
  }

  async function* run(
    input: RuntimeInput,
    signal: AbortSignal,
    state: ConversationState,
  ): AsyncGenerator<RuntimeEvent> {
    let toolChoice: ToolChoice | undefined;
    if (input.toolChoice !== undefined) {
      try {
        toolChoice = toPiToolChoice(input.toolChoice);
      } catch {
        yield {
          type: "failed",
          error: {
            code: "unsupported_tool_choice",
            message: "This runtime cannot force a specific tool choice.",
          },
        };
        return;
      }
    }

    const resourceLoader = await createLoader();
    const clientToolNames = new Set(input.clientTools.map((tool) => tool.name));
    const resolvedModel = await model();

    if (clientToolNames.size > 0) {
      const registered = await reserved();
      for (const name of clientToolNames) {
        if (!registered.has(name)) continue;
        yield {
          type: "failed",
          error: {
            code: "tool_name_conflict",
            message: `Tool name "${name}" is already registered by the server's Pi session.`,
          },
        };
        return;
      }
    }

    const pending = state.sidecar.pendingToolCalls;
    const endsWithToolResults = input.messages.at(-1)?.role === "tool";
    let restored = hasNativeSession(state);

    // A deliberate branch change abandons the pending call: the client is
    // writing a new turn instead of answering, so the open call cannot be
    // completed and its session branch is not continued.
    if (restored && pending.length > 0 && !endsWithToolResults) {
      resetConversation(state);
      restored = false;
    }

    const manager = openSession(state);
    const now = Date.now();
    let promptText: string | undefined;

    if (restored && pending.length > 0 && endsWithToolResults) {
      const assistantEntry = findAssistantEntry(manager, pending.map((call) => call.id));
      if (assistantEntry === undefined) {
        yield {
          type: "failed",
          error: {
            code: "session_mismatch",
            message: "The native session no longer holds the tool call these results answer.",
          },
        };
        return;
      }
      if (!branchAlreadyAnswered(manager, pending)) {
        // Pi persisted the blocked call with an error result; the client's real
        // result replaces that turn instead of following it.
        manager.branch(assistantEntry);
        for (const call of pending) {
          manager.appendMessage({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: "text", text: toolResultText(input.messages, call.id) }],
            isError: false,
            timestamp: now,
          });
        }
        state.manager = manager;
        persistSidecar(state);
      }
    } else {
      // The trailing client turn is the only part a native prompt can carry;
      // everything before it is imported once and is canonical from then on.
      const lastHistory = input.messages.findLastIndex(
        (message) => message.role === "assistant" || message.role === "tool",
      );
      promptText = toPromptText(input.messages.slice(lastHistory + 1));
      if (promptText === undefined) {
        yield {
          type: "failed",
          error: {
            code: restored ? "invalid_turn" : "unsupported_turn_shape",
            message: restored
              ? "The request carries no new user input."
              : "A native Pi session cannot be opened from tool results alone; start it with a user turn.",
          },
        };
        return;
      }
      if (!restored) {
        for (const message of toImportedMessages(input.messages.slice(0, lastHistory + 1), resolvedModel, now)) {
          manager.appendMessage(message);
        }
        state.manager = manager;
        persistSidecar(state);
      }
    }

    const queue = new EventQueue();
    const usageParts = emptyUsageParts();
    const emittedCalls = new Map<string, ClientToolCall>();
    let sawToolCalls = false;
    let sawAssistant = false;
    // A holder, not a local: the value is written from the event callback, and a
    // plain `let` would stay narrowed to its initial literal for the comparisons below.
    const outcome: { stopReason: AssistantMessage["stopReason"] } = { stopReason: "stop" };
    let steps = 0;
    let budgetExceeded = false;

    const sampling: Partial<SimpleStreamOptions> = {
      ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      ...(toolChoice === undefined ? {} : { toolChoice }),
    };

    const baseRuntime = await modelRuntime();
    const created = await createAgentSession({
      cwd,
      agentDir,
      model: resolvedModel,
      sessionManager: manager,
      settingsManager,
      resourceLoader,
      customTools: input.clientTools.map(toClientTool),
      modelRuntime: withSampling(baseRuntime, sampling),
    }).catch((error: unknown) => {
      queue.fail(error);
      queue.close();
      return undefined;
    });
    if (created === undefined) {
      yield* queue.drain();
      return;
    }
    const session = created.session;
    // Everything after this leaf belongs to the turn. Captured after creation
    // because Pi appends the session's own model/thinking entries there, and a
    // failed turn must leave neither of them nor anything newer in the context.
    const leafBeforeRun = manager.getBranch().at(-1)?.id;

    try {
      await bind(session);
    } catch (error) {
      // A session whose extensions did not start must not run as a smaller agent,
      // and a partially started one is torn down like any other: an MCP server
      // that already connected would otherwise outlive the turn.
      discardTurn(manager, state, leafBeforeRun);
      const failures = await teardown(session);
      queue.fail(withTeardownDetail(error, failures));
      queue.close();
      yield* queue.drain();
      return;
    }

    if (!(await awaitMcpTools(session, mcpReadyTimeoutMs, true))) {
      discardTurn(manager, state, leafBeforeRun);
      await teardown(session);
      queue.push({
        type: "failed",
        error: {
          code: "mcp_not_ready",
          message: `The configured MCP servers did not register their tools within ${mcpReadyTimeoutMs} ms.`,
        },
      });
      queue.close();
      yield* queue.drain();
      return;
    }

    // Second line, against the session the turn actually uses: a tool that is in
    // this registry but not in the probe's snapshot (an MCP server that connected
    // since) is still an ambiguous owner. Client tools are the ones this adapter
    // registered itself and are excluded by their source.
    const liveTools = new Set(
      session
        .getAllTools()
        .filter((tool) => tool.sourceInfo?.source !== "sdk")
        .map((tool) => tool.name),
    );
    // This turn saw the current registry, so the next request's pre-runtime check
    // uses exactly that: freshly discovered tools, extension changes included.
    reservedNames = liveTools;

    const conflict = [...clientToolNames].find((name) => liveTools.has(name));
    if (conflict !== undefined) {
      discardTurn(manager, state, leafBeforeRun);
      await teardown(session);
      queue.push({
        type: "failed",
        error: {
          code: "tool_name_conflict",
          message: `Tool name "${conflict}" is registered by the server's Pi session.`,
        },
      });
      queue.close();
      yield* queue.drain();
      return;
    }

    const sessionId = manager.getSessionId();
    clientToolsBySession.set(sessionId, clientToolNames);

    type PrepareRequestHook = NonNullable<typeof session.agent.prepareRequest>;
    /** A failed turn leaves nothing behind: the client may retry the same input. */
    const fail = (code: string, message: string): void => {
      discardTurn(manager, state, leafBeforeRun);
      queue.push({ type: "failed", error: { code, message } });
    };

    const previousPrepareRequest: PrepareRequestHook | undefined = session.agent.prepareRequest;
    const countedPrepareRequest = (async (request: Parameters<PrepareRequestHook>[0], prepareSignal?: AbortSignal) => {
      steps += 1;
      if (steps > maxSteps) {
        budgetExceeded = true;
        throw new Error("provider request budget exceeded");
      }
      return previousPrepareRequest?.(request, prepareSignal);
    }) as PrepareRequestHook;
    session.agent.prepareRequest = countedPrepareRequest;

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta") queue.push({ type: "text.delta", text: update.delta });
        else if (update.type === "thinking_delta") queue.push({ type: "reasoning.delta", text: update.delta });
        return;
      }
      if (event.type === "tool_execution_start") {
        if (!clientToolNames.has(event.toolName)) {
          queue.push({ type: "server_tool.started", callId: event.toolCallId, name: event.toolName });
        }
        return;
      }
      if (event.type === "tool_execution_end") {
        if (!clientToolNames.has(event.toolName)) {
          queue.push({
            type: "server_tool.finished",
            callId: event.toolCallId,
            name: event.toolName,
            isError: event.isError,
          });
        }
        return;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") return;

      const message = event.message;
      sawAssistant = true;
      outcome.stopReason = message.stopReason;
      usageParts.input += message.usage.input;
      usageParts.output += message.usage.output;
      usageParts.cacheRead += message.usage.cacheRead;
      usageParts.cacheWrite += message.usage.cacheWrite;
      for (const block of message.content) {
        // Only client-owned calls leave the runtime. A native tool ran here, and
        // an unknown name is Pi's repair round, not a client request.
        if (block.type !== "toolCall" || !clientToolNames.has(block.name)) continue;
        if (emittedCalls.has(block.id)) continue;
        const call = toClientCall(block);
        emittedCalls.set(block.id, call);
        sawToolCalls = true;
        queue.push({ type: "tool.call", call });
      }
    });

    const onAbort = (): void => {
      void session.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    void (async () => {
      try {
        if (promptText === undefined) {
          await session.agent.continue();
        } else {
          // An OpenAI client's message is text. Pi's command, skill-command and
          // prompt-template expansion belongs to Pi's own shell, not to a chat
          // boundary: a client that writes "/compact" means the characters.
          await session.prompt(promptText, { expandPromptTemplates: false });
        }

        if (!sawAssistant) {
          // An input handler or extension consumed the text without running the
          // agent; claiming a completed empty turn would hide that.
          fail("prompt_not_accepted", "The native agent did not accept the prompt as a user turn.");
          return;
        }
        if (budgetExceeded) {
          fail("step_budget_exceeded", "The runtime exceeded its provider request budget for this turn.");
          return;
        }
        if (!sawToolCalls && outcome.stopReason === "toolUse") {
          // The model asked for a tool that never became a client call: ending as
          // `stop` here would look like a successful empty answer.
          fail("unresolved_tool_call", "The model requested a tool this runtime could not deliver to the client.");
          return;
        }
        if (outcome.stopReason === "error" || outcome.stopReason === "aborted" || signal.aborted) {
          // Provider text can carry credentials or internal paths; the client gets a class.
          if (outcome.stopReason === "error") {
            fail("upstream_error", "The upstream model did not complete the request.");
          } else {
            fail("request_aborted", "The run was aborted before it completed.");
          }
          return;
        }

        recordTurn(state, manager, [...emittedCalls.values()]);
        queue.push({ type: "usage", usage: toGatewayUsage(usageParts) });
        queue.push({
          type: "completed",
          finishReason: sawToolCalls ? "tool_calls" : outcome.stopReason === "length" ? "length" : "stop",
        });
      } catch (error) {
        // A turn that never produced a completed answer leaves no trace in the
        // native session, exactly like the explicit adapter: a retry must not
        // append a second copy of the same request.
        discardTurn(manager, state, leafBeforeRun);
        queue.fail(error);
      } finally {
        settled = true;
        signal.removeEventListener("abort", onAbort);
        clientToolsBySession.delete(sessionId);
        queue.close();
      }
    })();

    try {
      yield* queue.drain();
    } finally {
      signal.removeEventListener("abort", onAbort);
      clientToolsBySession.delete(sessionId);
      if (!settled) {
        await session.abort();
        discardTurn(manager, state, leafBeforeRun);
      }
      unsubscribe();
      await teardown(session);
    }
  }

  /**
   * Keeps a failed turn out of the model's context.
   *
   * Pi persists every finalized message, so the entries of an aborted or failed
   * turn stay in the session file — they are history, and a native session does
   * not rewrite history. The model must not see them, though: a client that
   * retries its request would otherwise append a second copy of the same turn.
   * `appendContextEdit(id, null)` is Pi's own mechanism for that; it omits
   * entries from the projected context without touching what happened.
   */
  function discardTurn(
    manager: SessionManager,
    state: ConversationState,
    leafBeforeRun: string | undefined,
  ): void {
    try {
      if (leafBeforeRun !== undefined) {
        let started = false;
        for (const entry of manager.getBranch()) {
          if (!started) {
            if (entry.id === leafBeforeRun) started = true;
            continue;
          }
          const editable =
            entry.type === "message" &&
            (entry.message.role === "user" ||
              entry.message.role === "assistant" ||
              entry.message.role === "toolResult");
          if (editable) manager.appendContextEdit(entry.id, null);
        }
      }
      state.sidecar.pendingToolCalls = [];
      persistSidecar(state);
    } catch {
      // This runs on an already failing turn. The client must see that failure,
      // not a bookkeeping error on top of it.
    }
  }

  /**
   * Records the client calls this turn handed out, so a restarted gateway can
   * resume the branch that asked for them.
   *
   * Every call the client was told about is recorded, not just those of the last
   * assistant message: a batch that ran native tools alongside a client call can
   * legitimately end in another assistant message, and the client still owes an
   * answer for the call it was given.
   */
  function recordTurn(state: ConversationState, manager: SessionManager, calls: ClientToolCall[]): void {
    state.sidecar.pendingToolCalls = calls.flatMap((call): PendingToolCall[] => {
      const entryId = findAssistantEntry(manager, [call.id]);
      return entryId === undefined ? [] : [{ ...call, assistantEntryId: entryId }];
    });
    persistSidecar(state);
  }

  function toolResultText(messages: RuntimeMessage[], toolCallId: string): string {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === "tool" && message.toolCallId === toolCallId) return message.content;
    }
    return "";
  }

  return {
    async reservedToolNames() {
      return [...(await reserved())];
    },
    async pendingConversations(scope, toolCallIds) {
      return findPendingConversations(storeDir, scope, toolCallIds);
    },
    async startConversation(input: ConversationStart): Promise<RuntimeConversation> {
      return conversationFor({ conversationId: input.conversationId, scope: input.scope });
    },
    async resumeConversation(reference: ConversationReference): Promise<RuntimeConversation> {
      return conversationFor(reference);
    },
  };
}

function toClientCall(call: ToolCall): ClientToolCall {
  return { id: call.id, name: call.name, arguments: JSON.stringify(call.arguments) };
}

/** Import adapter: the client transcript becomes native context once. */
function toImportedMessages(messages: RuntimeMessage[], model: Model<any>, now: number) {
  return toPiMessages(withoutUnansweredTail(messages), model, now);
}
