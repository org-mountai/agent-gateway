/**
 * Pure mapping between the gateway's runtime contract and Pi's message shapes.
 *
 * Shared by the explicit Pi adapter (`pi.ts`) and the native-session adapter
 * (`pi-native.ts`, Schritt A). Nothing here touches a session, a provider or a
 * file: these are the two conversions both adapters must agree on — usage
 * counters and the transcript.
 */
import type { AssistantMessage, Message, Model, ToolCall } from "@earendil-works/pi-ai";
import type { RuntimeMessage, Usage } from "../runtime.ts";

/** Pi's token counters, i.e. the subset of `AssistantMessage["usage"]` this mapping needs. */
export interface PiUsageParts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Accumulates Pi's counters across every provider request in one turn. */
export function emptyUsageParts(): PiUsageParts {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * OpenAI-compatible usage from Pi's split counters.
 *
 * Pi reports `input` as the *uncached* prompt share: its own parsers subtract
 * both cache reads and cache writes from the provider's `prompt_tokens`. The
 * wire fields are therefore additive: `prompt_tokens = input + cacheRead +
 * cacheWrite` and `total_tokens = prompt_tokens + completion_tokens`.
 *
 * Pi's `totalTokens` is not reused: a provider that reports a different prompt
 * count would make `prompt_tokens + completion_tokens` disagree with the total,
 * and clients sum these fields.
 */
export function toGatewayUsage(parts: PiUsageParts): Usage {
  const prompt = parts.input + parts.cacheRead + parts.cacheWrite;
  return {
    prompt_tokens: prompt,
    completion_tokens: parts.output,
    total_tokens: prompt + parts.output,
  };
}

/** Usage placeholder for assistant messages that the gateway re-imports as history. */
export const EMPTY_USAGE: AssistantMessage["usage"] = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * Client `system`/`developer` content is context, not authority. It is folded
 * into the client's first user turn inside one delimited block, so the model
 * sees exactly one system message: the server-owned policy.
 */
const CLIENT_CONTEXT_OPEN = '<client_context source="client">';
const CLIENT_CONTEXT_CLOSE = "</client_context>";

function renderClientContext(parts: string[]): string {
  return [CLIENT_CONTEXT_OPEN, ...parts, CLIENT_CONTEXT_CLOSE].join("\n");
}

function parseArguments(raw: string): ToolCall["arguments"] {
  const parsed: unknown = raw.length === 0 ? {} : JSON.parse(raw);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as ToolCall["arguments"])
    : {};
}

/** Maps core messages onto Pi messages; tool names come from the calls. */
export function toPiMessages(messages: RuntimeMessage[], model: Model<any>, now: number): Message[] {
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const call of message.toolCalls) toolNames.set(call.id, call.name);
  }

  const context: string[] = [];
  const mapped: Message[] = [];

  for (const message of messages) {
    switch (message.role) {
      case "system":
      case "developer":
        if (message.content.length > 0) context.push(message.content);
        break;
      case "user":
        mapped.push({ role: "user", content: message.content, timestamp: now });
        break;
      case "tool":
        mapped.push({
          role: "toolResult",
          toolCallId: message.toolCallId,
          toolName: toolNames.get(message.toolCallId) ?? "unknown",
          content: [{ type: "text", text: message.content }],
          isError: false,
          timestamp: now,
        });
        break;
      case "assistant": {
        const content: AssistantMessage["content"] = [];
        if (message.content.length > 0) content.push({ type: "text", text: message.content });
        for (const call of message.toolCalls) {
          content.push({
            type: "toolCall",
            id: call.id,
            name: call.name,
            arguments: parseArguments(call.arguments),
          });
        }
        mapped.push({
          role: "assistant",
          content,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: EMPTY_USAGE,
          stopReason: message.toolCalls.length > 0 ? "toolUse" : "stop",
          timestamp: now,
        });
        break;
      }
    }
  }

  if (context.length === 0) return mapped;

  const block = renderClientContext(context);
  const firstUser = mapped.find((message) => message.role === "user");
  if (firstUser) {
    firstUser.content =
      typeof firstUser.content === "string"
        ? `${block}\n\n${firstUser.content}`
        : [{ type: "text", text: block }, ...firstUser.content];
    return mapped;
  }
  return [{ role: "user", content: block, timestamp: now }, ...mapped];
}

/**
 * A prefix that ends in an unanswered assistant tool call cannot become native
 * context: the provider would see a call nobody ever answered.
 */
export function withoutUnansweredTail(messages: RuntimeMessage[]): RuntimeMessage[] {
  const last = messages.at(-1);
  return last?.role === "assistant" && last.toolCalls.length > 0 ? messages.slice(0, -1) : messages;
}

/**
 * The one text a native Pi prompt can carry for a trailing client turn.
 *
 * `AgentSession.prompt()` takes text plus images, so a trailing block with
 * exactly one user message — and any client `system`/`developer` context, which
 * is folded the same way as in imported history — maps onto it. A block with no
 * user message, or with several, has no single-text form: it is reported as
 * unsupported instead of being silently merged into a turn the client never wrote.
 */
export function toPromptText(messages: RuntimeMessage[]): string | undefined {
  const context: string[] = [];
  const users: string[] = [];
  for (const message of messages) {
    if (message.role === "system" || message.role === "developer") {
      if (message.content.length > 0) context.push(message.content);
      continue;
    }
    if (message.role !== "user") return undefined;
    users.push(message.content);
  }
  const prompt = users.length === 1 ? users[0] : undefined;
  if (prompt === undefined) return undefined;
  return context.length === 0 ? prompt : `${renderClientContext(context)}\n\n${prompt}`;
}
