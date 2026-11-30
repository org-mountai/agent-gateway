import { randomUUID } from "node:crypto";
import type { ClientToolCall } from "../runtime.ts";
import type { CollectedTurn } from "./turn.ts";

export interface CompletionIdentity {
  id: string;
  model: string;
  created: number;
}

export function newCompletionId(): string {
  return `chatcmpl_${randomUUID()}`;
}

/** Client tool calls travel back verbatim; the server never runs them. */
export function toWireToolCall(call: ClientToolCall) {
  return {
    id: call.id,
    type: "function" as const,
    function: { name: call.name, arguments: call.arguments },
  };
}

/** Encodes a finished turn as an OpenAI-style `chat.completion` object. */
export function toCompletion(identity: CompletionIdentity, turn: CollectedTurn): unknown {
  return {
    id: identity.id,
    object: "chat.completion",
    created: identity.created,
    model: identity.model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: turn.text.length === 0 && turn.toolCalls.length > 0 ? null : turn.text,
          // One deliberate alias; adding a second one duplicates it in some clients.
          ...(turn.reasoning.length === 0 ? {} : { reasoning_content: turn.reasoning }),
          ...(turn.toolCalls.length === 0 ? {} : { tool_calls: turn.toolCalls.map(toWireToolCall) }),
        },
        finish_reason: turn.finishReason,
        logprobs: null,
      },
    ],
    ...(turn.usage === undefined ? {} : { usage: turn.usage }),
  };
}
