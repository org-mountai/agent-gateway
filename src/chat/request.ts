import { REASONING_EFFORTS } from "../runtime.ts";
import type {
  ClientToolCall,
  ClientToolDefinition,
  ReasoningEffort,
  RuntimeMessage,
  RuntimeToolChoice,
} from "../runtime.ts";
import type { GatewayLimits } from "../limits.ts";
import { invalidRequest, unsupported } from "../errors.ts";

/** The subset of OpenAI Chat Completions this gateway implements on purpose. */
export interface ChatRequest {
  model: string;
  stream: boolean;
  messages: RuntimeMessage[];
  clientTools: ClientToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /** Client-requested reasoning depth; a preference, never a policy override. */
  reasoningEffort?: ReasoningEffort;
  /**
   * `stream_options.include_usage` as sent. Absent means the gateway default of
   * reporting usage on the terminating chunk; only a streamed answer can carry it.
   */
  includeUsage?: boolean;
  toolChoice?: RuntimeToolChoice;
  metadata: Record<string, string>;
}

const SUPPORTED_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "tools",
  "tool_choice",
  "temperature",
  "max_tokens",
  "max_completion_tokens",
  "reasoning_effort",
  "stream_options",
  "metadata",
  "user",
]);

export function parseChatRequest(body: unknown, limits: GatewayLimits): ChatRequest {
  const record = asRecord(body, "body");

  for (const field of Object.keys(record)) {
    if (!SUPPORTED_FIELDS.has(field)) {
      throw unsupported(`Field "${field}" is not supported by this gateway.`, field);
    }
  }

  const model = record["model"];
  if (typeof model !== "string" || model.length === 0) {
    throw invalidRequest('"model" must be a non-empty string.', "model");
  }

  const stream = record["stream"] ?? false;
  if (typeof stream !== "boolean") throw invalidRequest('"stream" must be a boolean.', "stream");

  const messages = parseMessages(record["messages"], limits);
  const clientTools = parseTools(record["tools"], limits);
  const toolChoice = parseToolChoice(record["tool_choice"], clientTools);

  const temperature = record["temperature"];
  if (temperature !== undefined && (typeof temperature !== "number" || temperature < 0 || temperature > 2)) {
    throw invalidRequest('"temperature" must be a number between 0 and 2.', "temperature");
  }

  const maxTokens = parseTokenLimit(record);
  const reasoningEffort = parseReasoningEffort(record["reasoning_effort"]);
  const includeUsage = parseStreamOptions(record["stream_options"], stream);

  const metadata = parseMetadata(record["metadata"]);

  return {
    model,
    stream,
    messages,
    clientTools,
    metadata,
    ...(temperature === undefined ? {} : { temperature: temperature as number }),
    ...(maxTokens === undefined ? {} : { maxTokens: maxTokens as number }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(includeUsage === undefined ? {} : { includeUsage }),
    ...(toolChoice === undefined ? {} : { toolChoice }),
  };
}

/**
 * The single positive-integer cap of a request.
 *
 * `max_completion_tokens` is the current OpenAI name and `max_tokens` the legacy
 * one; both mean the same thing to this gateway, so they share one validation
 * rule and map onto the same runtime field. Sending both is permitted only when
 * the values agree; a disagreement is refused instead of silently picking one.
 */
/**
 * `stream_options` exists in the client protocol to control whether a streamed
 * answer reports token usage. The gateway encodes usage itself, so the only thing
 * to honour is that one switch; nothing is forwarded upstream.
 *
 * Deliberate narrowness: only `include_usage` is accepted, the object only makes
 * sense on a streamed response, and anything else is refused rather than dropped.
 */
function parseStreamOptions(value: unknown, stream: boolean): boolean | undefined {
  if (value === undefined) return undefined;
  if (!stream) {
    throw invalidRequest('"stream_options" requires "stream": true.', "stream_options");
  }

  const options = asRecord(value, "stream_options");
  for (const field of Object.keys(options)) {
    if (field !== "include_usage") {
      throw unsupported(
        `Field "stream_options.${field}" is not supported by this gateway.`,
        `stream_options.${field}`,
      );
    }
  }

  const includeUsage = options["include_usage"];
  if (includeUsage === undefined) return undefined;
  if (typeof includeUsage !== "boolean") {
    throw invalidRequest('"stream_options.include_usage" must be a boolean.', "stream_options.include_usage");
  }
  return includeUsage;
}

function parseTokenLimit(record: Record<string, unknown>): number | undefined {
  const current = positiveInteger(record["max_completion_tokens"], "max_completion_tokens");
  const legacy = positiveInteger(record["max_tokens"], "max_tokens");

  if (current !== undefined && legacy !== undefined && current !== legacy) {
    throw invalidRequest(
      '"max_completion_tokens" and "max_tokens" disagree; send one of them, or the same value in both.',
      "max_completion_tokens",
    );
  }
  return current ?? legacy;
}

/**
 * The client's reasoning depth, if it sent one.
 *
 * Only the levels Pi can express are accepted, and only as an exact string. The
 * field is a preference, so a level this deployment cannot apply is not an
 * error — but a value outside the vocabulary is, because silently accepting an
 * unknown tier would tell the client something the model never received. "off"
 * is not in the set: a client that does not want to influence reasoning omits
 * the field, which keeps one meaning per value.
 */
function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(REASONING_EFFORTS as readonly string[]).includes(value)) {
    throw invalidRequest(
      `"reasoning_effort" must be one of ${REASONING_EFFORTS.join(", ")}.`,
      "reasoning_effort",
    );
  }
  return value as ReasoningEffort;
}

function positiveInteger(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw invalidRequest(`"${field}" must be a positive integer.`, field);
  }
  return value as number;
}

function parseMessages(value: unknown, limits: GatewayLimits): RuntimeMessage[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw invalidRequest('"messages" must be a non-empty array.', "messages");
  }
  if (value.length > limits.maxMessages) {
    throw invalidRequest(
      `"messages" must not exceed ${limits.maxMessages} entries.`,
      "messages",
      "too_many_messages",
    );
  }

  return value.map((entry, index) => {
    const message = asRecord(entry, `messages[${index}]`);
    const role = message["role"];
    const content = message["content"];
    const where = `messages[${index}]`;

    switch (role) {
      case "system":
      case "developer":
        return { role, content: textContent(content, where) };
      case "user":
        return { role, content: textContent(content, where) };
      case "assistant": {
        const toolCalls = parseAssistantToolCalls(message["tool_calls"], where);
        const text = content === null || content === undefined ? "" : textContent(content, where);
        if (text.length === 0 && toolCalls.length === 0) {
          throw invalidRequest(`${where} must contain content or tool_calls.`, where);
        }
        return { role, content: text, toolCalls };
      }
      case "tool": {
        const toolCallId = message["tool_call_id"];
        if (typeof toolCallId !== "string" || toolCallId.length === 0) {
          throw invalidRequest(`${where} must contain "tool_call_id".`, `${where}.tool_call_id`);
        }
        return { role, toolCallId, content: textContent(content, where) };
      }
      default:
        throw unsupported(`Message role "${String(role)}" is not supported.`, `${where}.role`);
    }
  });
}

function textContent(value: unknown, where: string): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return textParts(value, where);
  throw invalidRequest(`${where}.content must be a string.`, `${where}.content`);
}

/**
 * Plain-text content parts, concatenated in the order the client sent them.
 *
 * OpenAI's text content is allowed to arrive as `[{type: "text", text}]` instead
 * of one string, and the first real client does send that shape: whenever one
 * message carries more than one text piece (a reminder or compaction line sharing
 * a message with tool results), it emits several text blocks rather than joining
 * them. Concatenation with no separator matches what that client does itself, so
 * the transcript the model sees is the one the client meant.
 *
 * Two rules keep this from becoming a back door:
 *
 * - Only `type: "text"` parts are accepted. Anything else — an image, audio, a
 *   file — is refused instead of dropped, because this model path is text-only
 *   and silently discarding an attachment would answer a question the model never
 *   saw.
 * - Extra keys inside a text part (`cache_control`, provider metadata) are
 *   ignored, not interpreted: the part is plain text, and a cache hint is not an
 *   instruction this gateway forwards or turns into prompt content.
 */
function textParts(parts: unknown[], where: string): string {
  const param = `${where}.content`;
  if (parts.length === 0) {
    throw invalidRequest(`${where}.content must not be an empty array.`, param);
  }

  let text = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (typeof part !== "object" || part === null || Array.isArray(part)) {
      throw invalidRequest(`${where}.content[${index}] must be an object.`, param);
    }

    const record = part as Record<string, unknown>;
    const type = record["type"];
    if (typeof type !== "string" || type.length === 0) {
      throw invalidRequest(`${where}.content[${index}].type must be a non-empty string.`, param);
    }
    if (type !== "text") {
      throw unsupported(
        `Content parts of type "${String(type)}" are not supported; this gateway accepts text parts only.`,
        param,
      );
    }

    const partText = record["text"];
    if (typeof partText !== "string") {
      throw invalidRequest(`${where}.content[${index}].text must be a string.`, param);
    }
    text += partText;
  }
  return text;
}

function parseAssistantToolCalls(value: unknown, where: string): ClientToolCall[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw invalidRequest(`${where}.tool_calls must be an array.`, `${where}.tool_calls`);
  }

  return value.map((entry, index) => {
    const at = `${where}.tool_calls[${index}]`;
    const call = asRecord(entry, at);
    const id = call["id"];
    if (typeof id !== "string" || id.length === 0) {
      throw invalidRequest(`${at}.id must be a non-empty string.`, `${at}.id`);
    }
    if (call["type"] !== "function") {
      throw unsupported('Only "function" tool calls are supported.', `${at}.type`);
    }
    const fn = asRecord(call["function"], `${at}.function`);
    const name = fn["name"];
    if (typeof name !== "string" || name.length === 0) {
      throw invalidRequest(`${at}.function.name must be a non-empty string.`, `${at}.function.name`);
    }
    const args = fn["arguments"] ?? "{}";
    if (typeof args !== "string") {
      throw invalidRequest(`${at}.function.arguments must be a JSON string.`, `${at}.function.arguments`);
    }
    return { id, name, arguments: args };
  });
}

function parseTools(value: unknown, limits: GatewayLimits): ClientToolDefinition[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalidRequest('"tools" must be an array.', "tools");
  if (value.length > limits.maxClientTools) {
    throw invalidRequest(
      `"tools" must not exceed ${limits.maxClientTools} entries.`,
      "tools",
      "too_many_tools",
    );
  }

  return value.map((entry, index) => {
    const at = `tools[${index}]`;
    const tool = asRecord(entry, at);
    if (tool["type"] !== "function") {
      throw unsupported('Only "function" tools are supported.', `${at}.type`);
    }
    const fn = asRecord(tool["function"], `${at}.function`);
    const name = fn["name"];
    if (typeof name !== "string" || name.length === 0) {
      throw invalidRequest(`${at}.function.name must be a non-empty string.`, `${at}.function.name`);
    }
    const description = fn["description"];
    if (description !== undefined && typeof description !== "string") {
      throw invalidRequest(`${at}.function.description must be a string.`, `${at}.function.description`);
    }
    return {
      name,
      ...(description === undefined ? {} : { description }),
      ...(fn["parameters"] === undefined ? {} : { parameters: fn["parameters"] }),
    };
  });
}

/**
 * Only the two choices with a neutral meaning are supported. Pi 1.7.0 has no
 * mapping for `required` or a named tool, so those are refused here instead of
 * being validated and dropped.
 */
function parseToolChoice(value: unknown, tools: ClientToolDefinition[]): RuntimeToolChoice | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === "auto" || value === "none") return value;
  if (typeof value === "object") {
    const choice = value as Record<string, unknown>;
    if (choice["type"] === "function") {
      const fn = asRecord(choice["function"], "tool_choice.function");
      const name = fn["name"];
      if (typeof name === "string" && !tools.some((tool) => tool.name === name)) {
        throw invalidRequest('"tool_choice" names a tool that was not offered.', "tool_choice");
      }
      throw unsupported('"tool_choice" cannot force a named function on this gateway.', "tool_choice");
    }
  }
  throw unsupported('"tool_choice" only supports "auto" or "none".', "tool_choice");
}

function parseMetadata(value: unknown): Record<string, string> {
  if (value === undefined || value === null) return {};
  const record = asRecord(value, "metadata");
  const entries: [string, string][] = [];
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "string") throw invalidRequest("metadata values must be strings.", `metadata.${key}`);
    entries.push([key, entry]);
  }
  return Object.fromEntries(entries);
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidRequest(
      `${where} must be a JSON object.`,
      where === "body" ? null : where,
    );
  }
  return value as Record<string, unknown>;
}
