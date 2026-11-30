import { conflict } from "../errors.ts";
import type { ClientToolCall, RuntimeMessage } from "../runtime.ts";

/** The one error a client sees for tool results that cannot be attributed. */
export const toolResultMismatch = (message: string) => conflict(message, "tool_result_mismatch");

/** The client tool calls a transcript answers, in order. */
export function toolResultIds(messages: RuntimeMessage[]): string[] {
  return messages.flatMap((message) => (message.role === "tool" ? [message.toolCallId] : []));
}

/**
 * A `role: "tool"` message is only accepted when it answers a call this
 * conversation actually handed out. An answer to nothing is a client bug, and
 * guessing which call it meant would silently corrupt the transcript.
 *
 * A turn without tool results is allowed: that is a client that chose to start a
 * different branch, which abandons the pending call.
 */
export function validateToolResults(messages: RuntimeMessage[], pending: ClientToolCall[]): void {
  const results: { toolCallId: string; index: number }[] = [];
  messages.forEach((message, index) => {
    if (message.role === "tool") results.push({ toolCallId: message.toolCallId, index });
  });

  if (results.length === 0) return;

  if (pending.length === 0) {
    throw toolResultMismatch("The request carries tool results but no client tool call is pending.");
  }

  const pendingIds = pending.map((call) => call.id).sort();
  const answeredIds = results.map((result) => result.toolCallId).sort();

  if (new Set(answeredIds).size !== answeredIds.length) {
    throw toolResultMismatch("The request answers the same tool call more than once.");
  }
  if (pendingIds.length !== answeredIds.length || pendingIds.some((id, index) => id !== answeredIds[index])) {
    throw toolResultMismatch("The tool results do not match the pending client tool calls.");
  }

  // Results must close the transcript: anything after them belongs to a new turn.
  const lastResultIndex = results.at(-1)?.index ?? -1;
  if (lastResultIndex !== messages.length - 1) {
    throw toolResultMismatch("Tool results must be the last messages of the request.");
  }
}
