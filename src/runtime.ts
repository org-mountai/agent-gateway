/**
 * The core needs semantics, not runtime-shaped payloads. This interface is the
 * draft from docs/architecture.md, narrowed to what the fake runtime and the
 * protocol harness actually exercise in phase 1.
 */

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
