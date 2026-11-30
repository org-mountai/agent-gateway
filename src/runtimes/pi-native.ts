/**
 * Native Pi runtime adapter (Schritt A spike).
 *
 * One `AgentSession` per turn, created from the conversation's native Pi
 * session. Unlike the explicit adapter (`pi.ts`), this one does not build an
 * `Agent` with a gateway-owned system prompt: it uses Pi's own resource
 * discovery, tools, settings and prompt assembly for an explicit `cwd` and
 * `agentDir`. The gateway therefore sees the same agent a person gets in that
 * directory, including AGENTS.md, skills, prompt templates and extensions.
 *
 * Three measured facts shape this file:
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
 *   tool results is refused instead of running without a policy.
 */
import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model, SimpleStreamOptions, ToolCall, ToolChoice } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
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
  /** Logical model resolved by the deployment. Pi never picks one here. */
  model: Model<any>;
  /** Canonical Pi model/auth runtime; absent means Pi builds one from `agentDir`. */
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
   * Provider requests allowed per turn, including Pi's own repair rounds.
   * Default: 8.
   */
  maxSteps?: number;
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

export function createPiNativeRuntime(options: PiNativeRuntimeOptions): AgentRuntime {
  const cwd = nonEmpty(options.cwd, "cwd");
  const agentDir = nonEmpty(options.agentDir, "agentDir");
  const storeDir = nonEmpty(options.storeDir, "storeDir");
  if (isInside(cwd, storeDir) || isInside(storeDir, cwd)) {
    throw new Error("Pi native runtime option \"storeDir\" must not overlap \"cwd\".");
  }

  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error("maxSteps must be a positive integer");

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

  let loaderPromise: Promise<DefaultResourceLoader> | undefined;
  let nativeToolNamesPromise: Promise<Set<string>> | undefined;

  /**
   * Resources are discovered once per runtime, like the CLI does per process.
   *
   * A workspace file, skill or extension that changes underneath a running
   * runtime is therefore not picked up until it is recreated: these sessions
   * serve the configuration the deployment started with. Schritt B decides the
   * reload policy; hiding it behind a per-turn reload here would mean paying
   * discovery on every request without measuring it.
   */
  function loader(): Promise<DefaultResourceLoader> {
    loaderPromise ??= (async () => {
      const created = new DefaultResourceLoader({
        ...options.loaderOptions,
        cwd,
        agentDir,
        extensionFactories: [
          (pi) => {
            pi.on("tool_call", (event, ctx) => {
              const owned = clientToolsBySession.get(ctx.sessionManager.getSessionId());
              if (!owned?.has(event.toolName)) return undefined;
              return { block: true, reason: CLIENT_TOOL_REASON, terminate: true };
            });
          },
        ],
        ...(appendix.length === 0
          ? {}
          : { appendSystemPromptOverride: (base: string[]) => [...base, ...appendix] }),
      });
      await created.reload();
      return created;
    })();
    return loaderPromise;
  }

  /**
   * The tool names the deployment's own Pi configuration registers.
   *
   * `session.getAllTools()` reports the registered definitions, not the active
   * ones: an inactive `grep` is still a name the deployment owns, and a client
   * tool that took it would shadow it the moment a later turn activates it.
   * The check is therefore deliberately conservative — every registered name is
   * reserved — rather than tracking which tools happen to be active this turn.
   *
   * Measured against Pi 1.7.0: a custom tool that reuses a built-in name silently
   * replaces the built-in one. The names are read once from a session without
   * client tools, so a colliding client tool is refused instead of deciding which
   * owner was meant.
   */
  function nativeToolNames(resourceLoader: DefaultResourceLoader): Promise<Set<string>> {
    nativeToolNamesPromise ??= (async () => {
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager,
        resourceLoader,
        model: options.model,
        ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
      });
      try {
        return new Set(session.getAllTools().map((tool) => tool.name));
      } finally {
        session.dispose();
      }
    })();
    return nativeToolNamesPromise;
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

    const resourceLoader = await loader();
    const clientToolNames = new Set(input.clientTools.map((tool) => tool.name));

    if (clientToolNames.size > 0) {
      const reserved = await nativeToolNames(resourceLoader);
      for (const name of clientToolNames) {
        if (!reserved.has(name)) continue;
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
        for (const message of toImportedMessages(input.messages.slice(0, lastHistory + 1), options.model, now)) {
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

    const created = await createAgentSession({
      cwd,
      agentDir,
      model: options.model,
      sessionManager: manager,
      settingsManager,
      resourceLoader,
      customTools: input.clientTools.map(toClientTool),
      ...(options.modelRuntime === undefined ? {} : { modelRuntime: options.modelRuntime }),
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

    const sessionId = manager.getSessionId();
    clientToolsBySession.set(sessionId, clientToolNames);

    // Pi's Agent does not forward sampling options itself, so this adapter wraps
    // the session's stream function. Only validated client values are added.
    //
    // Open point: the wrapper is no longer the function AgentSession marked with
    // `markRuntimeStreamFunction(..., modelRuntime)`, so the session resolves auth
    // for summaries on its own instead of trusting the runtime. Schritt B must
    // re-mark the wrapper and cover auth, summaries and compaction with tests.
    if (Object.keys(sampling).length > 0) {
      const streamFn: StreamFn = session.agent.streamFunction;
      session.agent.streamFunction = (model, context, piOptions) =>
        streamFn(model, context, { ...piOptions, ...sampling });
    }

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
      session.dispose();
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
