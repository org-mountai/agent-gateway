import { conflict } from "../errors.ts";
import type { ClientToolCall, RuntimeMessage } from "../runtime.ts";

/** The one error a client sees for tool results that cannot be attributed. */
export const toolResultMismatch = (message: string) => conflict(message, "tool_result_mismatch");

/**
 * The block of tool results that closes the transcript, oldest first.
 *
 * Only this block answers the current turn. Every earlier `role: "tool"` message
 * is closed history: it is followed by a later user or assistant message, so its
 * call was already answered and belongs to a finished turn. Treating those as
 * part of the answer is what breaks a client that resends the whole conversation
 * — and a client that renames colliding historical call ids (`raw` → `raw-2`) can
 * never match an id this gateway issued earlier anyway.
 *
 * The block is defined structurally, from the end of the transcript. There is no
 * name matching, no transcript similarity and no heuristic: a message is either in
 * the trailing run of tool messages or it is history.
 */
export function trailingToolResults(messages: RuntimeMessage[]): { toolCallId: string; content: string }[] {
  const block: { toolCallId: string; content: string }[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "tool") break;
    block.push({ toolCallId: message.toolCallId, content: message.content });
  }
  return block.reverse();
}

/**
 * The client tool calls this request answers, in order.
 *
 * Used for conversation recovery, so it must name only the current answer: a
 * historical result would otherwise match a conversation that is not the one the
 * client is continuing.
 */
export function toolResultIds(messages: RuntimeMessage[]): string[] {
  return trailingToolResults(messages).map((result) => result.toolCallId);
}

/**
 * A trailing `role: "tool"` block is only accepted when it answers the calls this
 * conversation actually has open. An answer to nothing is a client bug, and
 * guessing which call it meant would silently corrupt the transcript.
 *
 * A turn without such a block is allowed: that is a client that started a
 * different branch, or wrote a prompt after an old result, which abandons the
 * pending call. Historical results earlier in the transcript are not looked at —
 * they cannot be, and they are not needed to keep the check honest: the pending
 * set is consumed only when the *current* block matches it exactly.
 */
export function validateToolResults(messages: RuntimeMessage[], pending: ClientToolCall[]): void {
  const results = trailingToolResults(messages);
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
}
