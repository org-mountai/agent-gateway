/**
 * Pi runtime adapter (phase 2 spike).
 *
 * One low-level Pi `Agent` per turn, with a native Pi session per conversation
 * as the runtime's working state. The client's request supplies only what is
 * new: the current turn, or the tool results that answer a suspended call.
 *
 * Client-owned tools are registered so the model can see their schemas, but
 * `beforeToolCall` blocks them with `terminate`, which is Pi's documented way to
 * stop the loop before the follow-up provider request. The tool therefore never
 * runs, and the turn ends with the call in hand.
 */
import { existsSync, mkdirSync } from "node:fs";
import { Agent, type AgentTool, type AgentMessage, type StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, Model, SimpleStreamOptions, ToolCall, ToolChoice } from "@earendil-works/pi-ai";
import {
  DEFAULT_COMPACTION_SETTINGS,
  SessionManager,
  compact,
  convertToLlm,
  estimateTokens,
  findCutPoint,
  sessionEntryToContextMessages,
  shouldCompact,
} from "@earendil-works/pi-coding-agent";
import { ServerToolBudget } from "../runtime.ts";
import type {
  AgentRuntime,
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
  ServerTool,
} from "../runtime.ts";
import { truncateUtf8, utf8Bytes } from "../bytes.ts";
import { EventQueue } from "./pi-events.ts";
import { type PiUsageParts, emptyUsageParts, toGatewayUsage, toPiMessages, withoutUnansweredTail } from "./pi-mapping.ts";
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

/**
 * The usage arithmetic stays importable from this adapter under its old name;
 * the conversion itself lives in `pi-mapping.ts` because the native-session
 * adapter needs exactly the same wire fields.
 */
export { type PiUsageParts, emptyUsageParts, toGatewayUsage };

/**
 * A tool the deployment owns. Registered explicitly; never discovered.
 *
 * The shape is runtime-neutral (`ServerTool` in the core interface); the alias
 * stays so existing compositions and tests keep one name for it.
 */
export type PiServerTool = ServerTool;

export interface PiRuntimeOptions {
  /** Logical model resolved by the deployment; the adapter never picks one itself. */
  model: Model<any>;
  /** Pi stream function; a faux provider in tests, a configured provider later. */
  streamFn: StreamFn;
  /**
   * Server-owned system policy. Client `system`/`developer` content becomes
   * delimited context inside the client's own turn and can never replace it.
   */
  systemPrompt: string;
  /**
   * Where native sessions and their routing metadata live. A deployment must
   * supply a private directory; retention and deletion are its responsibility.
   */
  storeDir: string;
  /**
   * Provider requests allowed per turn, including repair rounds Pi runs itself
   * for invalid tool arguments. Default: 8.
   */
  maxSteps?: number;
  /**
   * Explicit server-owned tools. A client tool with the same name is rejected
   * per request instead of guessing which owner meant it.
   */
  serverTools?: PiServerTool[];
  /**
   * Byte budget for server tool results in one turn. Absent means unbounded,
   * which is the pre-phase-5 behaviour for deployments without stored-data tools.
   *
   * The budget is created per turn, not per tool object: it can never leak from
   * one conversation into another.
   */
  serverToolBudgetBytes?: number;
  /**
   * Compaction policy, applied at the start of a turn without a pending call.
   * Defaults to Pi's `DEFAULT_COMPACTION_SETTINGS`; never read from Pi settings.
   */
  compaction?: { enabled?: boolean; reserveTokens?: number; keepRecentTokens?: number };
}

const DEFAULT_MAX_STEPS = 8;

/** Pi's compaction settings shape, resolved once from the deployment option. */
interface ResolvedCompaction {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}
const CLIENT_TOOL_REASON = "client-owned tool forwarded to the caller";

/**
 * Pi's neutral tool selection is `auto` or `none`. Forcing a named tool or
 * `required` has no neutral mapping, so it fails instead of being dropped.
 */
function toPiToolChoice(choice: RuntimeToolChoice): ToolChoice {
  if (choice === "auto" || choice === "none") return choice;
  throw new Error(`unsupported tool choice ${JSON.stringify(choice)}`);
}

/** A client tool Pi may declare and preflight, but must never execute. */
function toPiTool(tool: ClientToolDefinition): AgentTool {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description ?? "",
    parameters: schemaOf(tool),
    async execute() {
      // Unreachable while `beforeToolCall` blocks every client-owned call.
      throw new Error(`client tool ${tool.name} must never run on the server`);
    },
  };
}

function schemaOf(tool: ClientToolDefinition): object {
  const parameters = tool.parameters;
  return typeof parameters === "object" && parameters !== null ? parameters : { type: "object", properties: {} };
}

/**
 * What the model is told when the turn's budget cannot hold a whole result.
 *
 * Metadata, not tool data: the marker itself is not charged to the budget, so an
 * exhausted budget still explains itself instead of looking like an empty answer.
 * The wording deliberately speaks about the gateway, never about the tool.
 */
function truncationMarker(limitBytes: number, producedBytes: number): string {
  return (
    `\n[agent-gateway: this server tool result was truncated because the per-turn server tool result budget ` +
    `of ${limitBytes} bytes is exhausted (the tool produced ${producedBytes} bytes).]`
  );
}

/**
 * Charges a server tool result to the turn budget and cuts it on a code point
 * boundary when it does not fit.
 *
 * A tool that reads `context.budget.remainingBytes` sizes its own answer and is
 * normally never cut here. This is the enforcement for tools that do not, so the
 * budget holds even for a third-party adapter.
 */
export function applyServerToolBudget(text: string, budget: ServerToolBudget): string {
  const produced = utf8Bytes(text);
  if (produced <= budget.remainingBytes) {
    budget.take(produced);
    return text;
  }
  const data = truncateUtf8(text, budget.remainingBytes);
  budget.take(utf8Bytes(data));
  return `${data}${truncationMarker(budget.limitBytes, produced)}`;
}

/** A server tool Pi may execute; its lifecycle is reported to the core. */
function toServerPiTool(tool: PiServerTool, queue: EventQueue, budget: ServerToolBudget): AgentTool {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    async execute(callId, args, signal) {
      queue.push({ type: "server_tool.started", callId, name: tool.name });
      try {
        const produced = await tool.execute(args as Record<string, unknown>, {
          signal: signal ?? new AbortController().signal,
          budget,
        });
        queue.push({ type: "server_tool.finished", callId, name: tool.name, isError: false });
        return { content: [{ type: "text", text: applyServerToolBudget(produced, budget) }], details: undefined };
      } catch (error) {
        queue.push({ type: "server_tool.finished", callId, name: tool.name, isError: true });
        throw error;
      }
    },
  };
}

function openSession(state: ConversationState): SessionManager {
  if (state.manager) return state.manager;
  const file = state.sidecar.sessionFile;
  if (file !== undefined && existsSync(file)) {
    state.manager = SessionManager.open(file, state.sessionDir);
    return state.manager;
  }
  mkdirSync(state.workspaceDir, { recursive: true });
  mkdirSync(state.sessionDir, { recursive: true });
  state.manager = SessionManager.create(state.workspaceDir, state.sessionDir);
  return state.manager;
}

function isAssistantWithCalls(message: AgentMessage): message is AssistantMessage {
  return (
    message.role === "assistant" &&
    message.content.some((block) => block.type === "toolCall")
  );
}

/** The turn's new messages after `existing`: what the session should record. */
function newMessages(agent: Agent, existing: number): AgentMessage[] {
  return agent.state.messages.slice(existing);
}

/**
 * Session entries take plain model messages, not Pi-only summary roles, and
 * never the system prompt: the policy is deployment-owned and rebuilt per run.
 */
function isPersistable(message: AgentMessage): message is Message {
  return message.role === "user" || message.role === "assistant" || message.role === "toolResult";
}

function clientCallsOf(message: AssistantMessage, clientToolNames: Set<string>): PendingToolCall[] {
  return message.content.flatMap((block) =>
    block.type === "toolCall" && clientToolNames.has(block.name)
      ? [{ id: block.id, name: block.name, arguments: JSON.stringify(block.arguments), assistantEntryId: "" }]
      : [],
  );
}

export function createPiRuntime(options: PiRuntimeOptions): AgentRuntime {
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  if (!Number.isInteger(maxSteps) || maxSteps < 1) throw new Error("maxSteps must be a positive integer");

  const compaction: ResolvedCompaction = {
    enabled: options.compaction?.enabled ?? DEFAULT_COMPACTION_SETTINGS.enabled,
    reserveTokens: options.compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    keepRecentTokens: options.compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  };
  for (const key of ["reserveTokens", "keepRecentTokens"] as const) {
    const value = compaction[key];
    if (!Number.isInteger(value) || value < 0) throw new Error(`compaction.${key} must be a non-negative integer`);
  }

  if (
    options.serverToolBudgetBytes !== undefined &&
    (!Number.isInteger(options.serverToolBudgetBytes) || options.serverToolBudgetBytes < 1)
  ) {
    throw new Error("serverToolBudgetBytes must be a positive integer.");
  }

  const serverTools = new Map<string, PiServerTool>();
  for (const tool of options.serverTools ?? []) {
    if (serverTools.has(tool.name)) throw new Error(`duplicate server tool "${tool.name}"`);
    serverTools.set(tool.name, tool);
  }

  const conversations = new Map<string, RuntimeConversation>();

  function conversationFor(reference: ConversationReference & { scope?: ConversationScope }): RuntimeConversation {
    const existing = conversations.get(reference.conversationId);
    if (existing) return existing;

    const state = loadConversationState(options.storeDir, reference.conversationId, reference.scope);

    const created: RuntimeConversation = {
      reference,
      run: (input, signal) => run(input, signal, state),
      pendingToolCalls: async () => {
        if (state.sidecar.pendingToolCalls.length === 0) return [];
        const manager = openSession(state);
        const ids = state.sidecar.pendingToolCalls.map((call) => call.id);
        const found = manager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "assistant" &&
              ids.every((id) =>
                entry.message.role === "assistant" &&
                entry.message.content.some((block) => block.type === "toolCall" && block.id === id),
              ),
          );
        return found
          ? state.sidecar.pendingToolCalls.map(({ id, name, arguments: args }): ClientToolCall => ({ id, name, arguments: args }))
          : [];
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

    const clientToolNames = new Set(input.clientTools.map((tool) => tool.name));
    for (const name of clientToolNames) {
      if (serverTools.has(name)) throw new Error(`client tool "${name}" collides with a server tool`);
    }

    const queue = new EventQueue();
    const now = Date.now();

    // The transcript supplies only what is new: the suffix after the last
    // assistant/tool turn. Older history is already native and never re-imported.
    const lastHistory = input.messages.findLastIndex(
      (message) => message.role === "assistant" || message.role === "tool",
    );
    const history = input.messages.slice(0, lastHistory + 1);
    const suffix = input.messages.slice(lastHistory + 1);
    const pending = state.sidecar.pendingToolCalls;
    const endsWithToolResults = input.messages.at(-1)?.role === "tool";

    let restored = hasNativeSession(state);
    // A deliberate branch change abandons the pending call: start a fresh native
    // session from what the client sent instead of merging two branches silently.
    if (restored && pending.length > 0 && !endsWithToolResults) {
      resetConversation(state);
      restored = false;
    }

    const manager = openSession(state);
    let prompt: Message[] | undefined;

    if (restored && pending.length > 0 && endsWithToolResults) {
      // Resume: replace the suspend placeholder with the client's real results.
      const assistantEntry = findAssistantEntry(manager, pending.map((call) => call.id));
      if (assistantEntry === undefined) {
        resetConversation(state);
        importHistory(state, openSession(state), toPiMessages(withoutUnansweredTail(input.messages), options.model, now));
      } else if (branchAlreadyAnswered(manager, pending)) {
        // A retry after a crash between the branch and the sidecar write.
      } else {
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
        persistSidecar(state);
      }
    } else if (restored && suffix.length > 0) {
      prompt = toPiMessages(suffix, options.model, now);
      if (!prompt.some((message) => message.role === "user")) {
        yield {
          type: "failed",
          error: { code: "invalid_turn", message: "The request carries no new user input." },
        };
        return;
      }
    } else if (restored) {
      // A transcript without new input cannot be continued natively: start over
      // from what the client sent instead of merging two branches silently.
      resetConversation(state);
      importHistory(state, openSession(state), toPiMessages(withoutUnansweredTail(input.messages), options.model, now));
    } else {
      importHistory(state, manager, toPiMessages(withoutUnansweredTail(history), options.model, now));
      if (suffix.length > 0) {
        prompt = toPiMessages(suffix, options.model, now);
        if (!prompt.some((message) => message.role === "user")) {
          yield {
            type: "failed",
            error: { code: "invalid_turn", message: "The request carries no new user input." },
          };
          return;
        }
      }
    }

    const activeManager = openSession(state);

    // Compaction only at the start of a turn and only without a pending call:
    // the cut point must never separate a call from the result it waits for.
    if (restored && pending.length === 0) {
      await compactIfNeeded(activeManager, signal);
    }

    const context = activeManager.buildSessionContext().messages;

    const emittedCalls = new Set<string>();
    const usageParts = emptyUsageParts();
    let sawToolCalls = false;
    let stopReason = "stop" as AssistantMessage["stopReason"];
    let steps = 0;
    let budgetExceeded = false;

    // Pi's Agent does not forward sampling options itself, so the adapter wraps the
    // stream function. Only validated client values are added; nothing is invented.
    const sampling: Partial<SimpleStreamOptions> = {
      ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      ...(toolChoice === undefined ? {} : { toolChoice }),
    };
    const streamFn: StreamFn = (model, piContext, piOptions) =>
      options.streamFn(model, piContext, { ...piOptions, ...sampling });

    // Per turn, not per runtime: two conversations never share a budget.
    const toolBudget = new ServerToolBudget(options.serverToolBudgetBytes);

    const agent = new Agent({
      initialState: {
        systemPrompt: options.systemPrompt,
        model: options.model,
        tools: [
          ...[...serverTools.values()].map((tool) => toServerPiTool(tool, queue, toolBudget)),
          ...input.clientTools.map(toPiTool),
        ],
        messages: context,
      },
      convertToLlm,
      streamFn,
      prepareRequest: async () => {
        steps += 1;
        if (steps > maxSteps) {
          budgetExceeded = true;
          throw new Error("provider request budget exceeded");
        }
      },
      beforeToolCall: async ({ toolCall }) =>
        clientToolNames.has(toolCall.name)
          ? { block: true, reason: CLIENT_TOOL_REASON, terminate: true }
          : undefined,
    });

    // Pi may prepend the system prompt to the restored context; count from there.
    const producedFrom = agent.state.messages.length;

    const emitCall = (call: ToolCall): void => {
      if (emittedCalls.has(call.id)) return;
      emittedCalls.add(call.id);
      sawToolCalls = true;
      const clientCall: ClientToolCall = {
        id: call.id,
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      };
      queue.push({ type: "tool.call", call: clientCall });
    };

    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "message_update") {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta") queue.push({ type: "text.delta", text: update.delta });
        return;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") return;

      const message = event.message;
      stopReason = message.stopReason;
      usageParts.input += message.usage.input;
      usageParts.output += message.usage.output;
      usageParts.cacheRead += message.usage.cacheRead;
      usageParts.cacheWrite += message.usage.cacheWrite;
      for (const block of message.content) {
        // Only client-owned calls leave the runtime. A server tool ran here, and
        // an unknown name is Pi's repair round, not a client request.
        if (block.type !== "toolCall" || !clientToolNames.has(block.name)) continue;
        emitCall(block);
      }
    });

    const abort = (): void => agent.abort();
    signal.addEventListener("abort", abort, { once: true });

    let settled = false;
    void (async () => {
      try {
        if (prompt !== undefined && prompt.length > 0) await agent.prompt(prompt);
        else await agent.continue();

        if (budgetExceeded) {
          queue.push({
            type: "failed",
            error: {
              code: "step_budget_exceeded",
              message: "The runtime exceeded its provider request budget for this turn.",
            },
          });
          return;
        }
        if (!sawToolCalls && stopReason === "toolUse") {
          // The model asked for a tool that never became a client call: ending as
          // `stop` here would look like a successful empty answer.
          queue.push({
            type: "failed",
            error: {
              code: "unresolved_tool_call",
              message: "The model requested a tool this runtime could not deliver to the client.",
            },
          });
          return;
        }
        if (stopReason === "error" || stopReason === "aborted") {
          // Provider text can carry credentials or internal paths; the client gets a class.
          queue.push({
            type: "failed",
            error:
              stopReason === "error"
                ? { code: "upstream_error", message: "The upstream model did not complete the request." }
                : { code: "request_aborted", message: "The run was aborted before it completed." },
          });
          return;
        }

        // Only a successful turn reaches the native session. A failed or aborted
        // turn leaves no trace, so a client retry cannot duplicate it.
        recordTurn(activeManager, state, newMessages(agent, producedFrom), clientToolNames);
        queue.push({ type: "usage", usage: toGatewayUsage(usageParts) });
        queue.push({
          type: "completed",
          finishReason: sawToolCalls ? "tool_calls" : stopReason === "length" ? "length" : "stop",
        });
      } catch (error) {
        queue.fail(error);
      } finally {
        settled = true;
        signal.removeEventListener("abort", abort);
        queue.close();
      }
    })();

    try {
      yield* queue.drain();
    } finally {
      signal.removeEventListener("abort", abort);
      if (!settled) agent.abort();
      unsubscribe();
    }
  }

  /**
   * Compacts the native session when the projected context approaches the
   * model's window. A failing summarization is not fatal: the turn runs with the
   * uncompacted context instead of failing user work.
   */
  async function compactIfNeeded(manager: SessionManager, signal: AbortSignal): Promise<void> {
    if (!compaction.enabled) return;
    const projected = manager.buildSessionContext().messages;
    const tokens = projected.reduce((sum, message) => sum + estimateTokens(message), 0);
    if (!shouldCompact(tokens, options.model.contextWindow, compaction)) return;

    const branch = manager.getBranch();
    const cut = findCutPoint(branch, 0, branch.length, compaction.keepRecentTokens);
    const firstKept = branch[cut.firstKeptEntryIndex];
    if (firstKept === undefined) return;

    const messagesToSummarize = branch
      .slice(0, cut.firstKeptEntryIndex)
      .flatMap((entry) => sessionEntryToContextMessages(entry));
    if (messagesToSummarize.length === 0) return;
    const turnPrefixMessages = cut.isSplitTurn && cut.turnStartIndex >= 0
      ? branch.slice(cut.turnStartIndex, cut.firstKeptEntryIndex).flatMap((entry) => sessionEntryToContextMessages(entry))
      : [];

    try {
      const result = await compact(
        {
          firstKeptEntryId: firstKept.id,
          messagesToSummarize,
          turnPrefixMessages,
          isSplitTurn: cut.isSplitTurn,
          tokensBefore: tokens,
          fileOps: { read: new Set(), written: new Set(), edited: new Set() },
          settings: compaction,
        },
        options.model,
        undefined,
        undefined,
        undefined,
        signal,
        "off",
        options.streamFn,
      );
      manager.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details, false, result.usage);
    } catch {
      // Non-fatal: the turn continues with the uncompacted context.
    }
  }

  function importHistory(state: ConversationState, manager: SessionManager, messages: Message[]): void {
    for (const message of messages) manager.appendMessage(message);
    persistSidecar(state);
  }

  function toolResultText(messages: RuntimeMessage[], toolCallId: string): string {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === "tool" && message.toolCallId === toolCallId) return message.content;
    }
    return "";
  }

  function recordTurn(
    manager: SessionManager,
    state: ConversationState,
    produced: AgentMessage[],
    clientToolNames: Set<string>,
  ): void {
    let assistantEntryId: string | undefined;
    let calls: PendingToolCall[] = [];

    for (const message of produced) {
      if (!isPersistable(message)) continue;
      const entryId = manager.appendMessage(message);
      if (!isAssistantWithCalls(message)) continue;
      assistantEntryId = entryId;
      calls = clientCallsOf(message, clientToolNames);
    }

    state.sidecar.pendingToolCalls =
      assistantEntryId === undefined ? [] : calls.map((call) => ({ ...call, assistantEntryId }));
    persistSidecar(state);
  }

  /**
   * Conversations of one scope that still wait for exactly these client calls.
   *
   * The store already holds everything this needs: each conversation's sidecar
   * names its scope and its open calls, so no second index and no new store is
   * introduced. Two rules keep it safe:
   *
   * - the scope is compared before any call id is looked at, so a stored
   *   conversation of another principal or another logical model is never even a
   *   candidate for a match;
   * - the open call set must be identical, not overlapping, and a conversation
   *   whose native session file is gone is skipped, because resuming it would
   *   rebuild a history that no longer exists.
   *
   * Only conversation ids are returned. Deciding what zero or several matches
   * mean stays in the core, which is also where the error codes live.
   */
  return {
    async pendingConversations(scope, toolCallIds) {
      return findPendingConversations(options.storeDir, scope, toolCallIds);
    },
    async startConversation(input: ConversationStart): Promise<RuntimeConversation> {
      return conversationFor({ conversationId: input.conversationId, scope: input.scope });
    },
    async resumeConversation(reference: ConversationReference): Promise<RuntimeConversation> {
      return conversationFor(reference);
    },
  };
}
