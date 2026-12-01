/**
 * The core needs semantics, not runtime-shaped payloads. This interface is the
 * draft from docs/architecture.md, narrowed to what the fake runtime and the
 * protocol harness actually exercise in phase 1.
 */

/** A tool the deployment owns and executes on the server. */
export interface ServerTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments the model may pass. */
  parameters: object;
  /**
   * Runs under the deployment's policy. The returned text goes to the model.
   *
   * The context carries the cancellation signal and the budget of the turn this
   * call belongs to. A tool that knows how much room is left can size its own
   * answer; the runtime still enforces the budget for a tool that does not.
   */
  execute(args: Record<string, unknown>, context: ServerToolContext): Promise<string>;
}

/**
 * What a server tool may use while it runs. Created per turn, never shared:
 * two conversations in flight cannot spend each other's budget.
 */
export interface ServerToolContext {
  signal: AbortSignal;
  budget: ServerToolBudget;
}

/**
 * The byte budget for server tool results in one turn.
 *
 * It bounds what enters the model context, not how often a tool may run: a turn
 * with an exhausted budget still executes its tools and reports every result —
 * truncated, with an explicit marker, never silently dropped.
 */
export class ServerToolBudget {
  /** `Infinity` means unbounded: a runtime composed without a budget keeps its old behaviour. */
  readonly limitBytes: number;
  usedBytes = 0;

  constructor(limitBytes: number = Number.POSITIVE_INFINITY) {
    if (Number.isNaN(limitBytes) || limitBytes <= 0) {
      throw new Error("A server tool budget must be a positive number of bytes.");
    }
    this.limitBytes = limitBytes;
  }

  get remainingBytes(): number {
    return Math.max(0, this.limitBytes - this.usedBytes);
  }

  /** Accounts `bytes`; returns how many of them fit into the remaining budget. */
  take(bytes: number): number {
    const granted = Math.max(0, Math.min(bytes, this.remainingBytes));
    this.usedBytes += granted;
    return granted;
  }
}

/** A budget for a caller that has no runtime: tests, embeddings, other adapters. */
export function createServerToolBudget(limitBytes?: number): ServerToolBudget {
  return new ServerToolBudget(limitBytes);
}

/** A tool the client owns and executes. The gateway only ever forwards it. */
export interface ClientToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema as supplied by the client; validated, never interpreted here. */
  parameters?: unknown;
}

/** A tool call the runtime wants the client to perform. */
export interface ClientToolCall {
  id: string;
  name: string;
  /** Raw JSON string, exactly as it must appear on the wire. */
  arguments: string;
}

export type RuntimeMessage =
  | { role: "system"; content: string }
  | { role: "developer"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls: ClientToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

/** What identifies one conversation from the client's side. */
export interface ConversationScope {
  principalId: string;
  modelId: string;
  clientConversationId: string;
}

export interface ConversationStart {
  /** Gateway-scoped identity: already namespaced by principal and logical model. */
  conversationId: string;
  model: string;
  /**
   * The scope that identity stands for. A runtime that persists routing metadata
   * records it, so a restarted gateway can tell whose conversation a stored
   * pending call belongs to instead of inferring it from a path or a call id.
   */
  scope?: ConversationScope;
}

export interface ConversationReference {
  conversationId: string;
}

/** Tool selection as requested by the client, normalized by the request parser. */
export type RuntimeToolChoice = "auto" | "none" | "required" | { name: string };

/**
 * Thinking levels a client may request, spelled as Pi's `ThinkingLevel`.
 *
 * "off" is deliberately absent: a client that wants no reasoning preference
 * simply omits the field, so there is one way to say it. `minimal` is accepted
 * because Pi accepts it, even though the first client never sends it.
 */
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface RuntimeInput {
  /** Full validated transcript for this turn, oldest first. */
  messages: RuntimeMessage[];
  /** Client tools offered for this turn. The runtime must never execute them. */
  clientTools: ClientToolDefinition[];
  requestId: string;
  deviceId?: string;
  /** Validated sampling limits. A runtime either honours them or fails; never drops them. */
  maxTokens?: number;
  temperature?: number;
  toolChoice?: RuntimeToolChoice;
  /**
   * Client-requested reasoning depth, validated by the request parser.
   *
   * This is a sampling preference, never policy: the deployment's reasoning
   * default, the system prompt, the server tools and the session stay
   * server-owned. A runtime whose model path has no effort mapping records the
   * value and does not apply it — the gateway must not claim the client's wish
   * was honoured, and must not fail a request merely because it cannot be.
   */
  reasoningEffort?: ReasoningEffort;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export type RuntimeFailure = {
  code: string;
  message: string;
};

export type RuntimeEvent =
  | { type: "text.delta"; text: string }
  | { type: "reasoning.delta"; text: string }
  | { type: "tool.call"; call: ClientToolCall }
  | { type: "server_tool.started"; callId: string; name: string }
  | { type: "server_tool.finished"; callId: string; name: string; isError: boolean }
  | { type: "usage"; usage: Usage }
  | { type: "completed"; finishReason: "stop" | "length" | "tool_calls" }
  | { type: "failed"; error: RuntimeFailure };

export interface RuntimeConversation {
  readonly reference: ConversationReference;
  run(input: RuntimeInput, signal: AbortSignal): AsyncIterable<RuntimeEvent>;
  /**
   * Optional: the client tool calls this runtime still waits for.
   *
   * A gateway that restarted has no in-memory pending record. Asking the runtime
   * keeps the core the validating instance instead of loosening the check.
   */
  pendingToolCalls?(): Promise<ClientToolCall[]>;
  dispose(): Promise<void>;
}

export interface AgentRuntime {
  startConversation(input: ConversationStart): Promise<RuntimeConversation>;
  resumeConversation(reference: ConversationReference): Promise<RuntimeConversation>;
  /**
   * Optional: server-side tool names this runtime reserves beyond the
   * deployment's static configuration.
   *
   * A runtime that discovers its tools (a native agent session, say) cannot name
   * them in `GatewayConfig.serverToolNames` at startup. The request path asks
   * once before the conversation opens, so a client tool with an ambiguous owner
   * is still a request error — never a failure discovered halfway through a
   * turn. Implementations must answer from state they already resolved, and are
   * expected to cache: this is called on the request path.
   */
  reservedToolNames?(): Promise<readonly string[]>;
  /**
   * Optional: conversations of this scope that are still waiting for exactly
   * these client tool calls, found in whatever the runtime persisted.
   *
   * This is what lets a restarted gateway answer a tool result from a client
   * that sends no conversation header. The runtime only *locates*; the core
   * still decides what zero or several matches mean, and only after
   * authentication established the scope. A returned id is therefore a locator
   * inside the caller's own namespace, never a credential.
   */
  pendingConversations?(
    scope: { principalId: string; modelId: string },
    toolCallIds: readonly string[],
  ): Promise<string[]>;
}
