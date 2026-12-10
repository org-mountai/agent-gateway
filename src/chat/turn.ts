import { GatewayError } from "../errors.ts";
import type { ClientToolCall, RuntimeConversation, RuntimeEvent, RuntimeInput } from "../runtime.ts";

/** Contract violations the gateway refuses to paper over. */
export const OWNERSHIP_VIOLATION = "tool_ownership_violation";

/**
 * Runs one turn and forwards runtime events, enforcing the invariant that the
 * runtime never claims to have executed a client tool.
 */
export async function* runTurn(
  conversation: RuntimeConversation,
  input: RuntimeInput,
  signal: AbortSignal,
): AsyncGenerator<RuntimeEvent> {
  const clientToolNames = new Set(input.clientTools.map((tool) => tool.name));

  for await (const event of conversation.run(input, signal)) {
    if (event.type === "server_tool.started" && clientToolNames.has(event.name)) {
      throw new GatewayError(
        502,
        "server_error",
        OWNERSHIP_VIOLATION,
        "The runtime attempted to execute a tool owned by the client.",
      );
    }
    if (event.type === "tool.call" && !clientToolNames.has(event.call.name)) {
      throw new GatewayError(
        502,
        "server_error",
        "unknown_tool_call",
        "The runtime requested a tool the client did not offer.",
      );
    }
    // A runtime that reports a generic abort must not hide the gateway's stated
    // reason (timeout or client close). The reason is the more precise fact.
    if (event.type === "failed" && signal.aborted && signal.reason instanceof GatewayError) {
      throw signal.reason;
    }
    yield event;
  }

  // A cancellation with a stated reason wins over a silently truncated turn.
  if (signal.aborted && signal.reason instanceof GatewayError) throw signal.reason;
}

export type FinishReason = "stop" | "length" | "tool_calls";

export interface CollectedTurn {
  text: string;
  /** Reasoning under a single representation; never duplicated by aliases. */
  reasoning: string;
  toolCalls: ClientToolCall[];
  finishReason: FinishReason;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  serverToolCalls: string[];
}

/** Drains a turn for a non-streaming response. */
export async function collectTurn(events: AsyncIterable<RuntimeEvent>): Promise<CollectedTurn> {
  let text = "";
  let reasoning = "";
  let finishReason: FinishReason | undefined;
  const toolCalls: ClientToolCall[] = [];
  const serverToolCalls: string[] = [];
  let usage: CollectedTurn["usage"];

  for await (const event of events) {
    switch (event.type) {
      case "text.delta":
        text += event.text;
        break;
      case "tool.call":
        toolCalls.push(event.call);
        break;
      case "server_tool.started":
        serverToolCalls.push(event.name);
        break;
      case "usage":
        usage = event.usage;
        break;
      case "completed":
        finishReason = event.finishReason;
        break;
      case "failed":
        throw new GatewayError(502, "server_error", event.error.code, event.error.message);
      case "reasoning.delta":
        reasoning += event.text;
        break;
      case "server_tool.finished":
        break;
    }
  }

  if (!finishReason) {
    throw new GatewayError(502, "server_error", "runtime_incomplete", "The runtime ended without completing.");
  }

  return {
    text,
    reasoning,
    toolCalls,
    finishReason,
    serverToolCalls,
    ...(usage === undefined ? {} : { usage }),
  };
}

/** Observations a caller needs after a turn, including a streamed one. */
export interface TurnTracker {
  toolCalls: ClientToolCall[];
  finishReason?: FinishReason;
}

/** Records tool calls and the finish reason while events pass through. */
export async function* trackTurn(
  events: AsyncIterable<RuntimeEvent>,
  tracker: TurnTracker,
): AsyncGenerator<RuntimeEvent> {
  for await (const event of events) {
    if (event.type === "tool.call") tracker.toolCalls.push(event.call);
    if (event.type === "completed") tracker.finishReason = event.finishReason;
    yield event;
  }
}
