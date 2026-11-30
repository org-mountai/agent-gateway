import type { ServerResponse } from "node:http";
import { GatewayError, toClientError } from "../errors.ts";
import type { RuntimeEvent } from "../runtime.ts";
import type { CompletionIdentity } from "./json.ts";

export const SSE_HEADERS: Record<string, string> = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  // Proxies that buffer would break token-level delivery and cancellation.
  "x-accel-buffering": "no",
};

/**
 * Encodes a turn as OpenAI-compatible `chat.completion.chunk` events.
 *
 * Deliberate deviations, documented in docs/implementation-notes.md:
 * - `usage` rides on the terminating chunk instead of a separate usage chunk.
 * - reasoning is emitted only as `reasoning_content`, never duplicated under
 *   another alias (Open Minis renders duplicates).
 */
export interface SseRecording {
  headers: Record<string, string>;
  frames: string[];
}

export interface SseStreamOptions {
  /** Records the emitted frames so a retry can replay the same bytes. */
  recording?: SseRecording;
  /**
   * Whether the terminating chunk carries `usage`.
   *
   * `stream_options.include_usage: false` suppresses it. The default is `true`,
   * which is this gateway's documented behaviour rather than OpenAI's default, so
   * that a client that never heard of `stream_options` keeps receiving usage.
   */
  includeUsage?: boolean;
}

export async function writeSseStream(
  response: ServerResponse,
  identity: CompletionIdentity,
  events: AsyncIterable<RuntimeEvent>,
  extraHeaders: Record<string, string> = {},
  { recording, includeUsage = true }: SseStreamOptions = {},
): Promise<void> {
  const headers = { ...SSE_HEADERS, ...extraHeaders };
  response.writeHead(200, headers);
  if (recording) {
    recording.headers = headers;
    recording.frames = [];
  }
  let closed = false;
  response.on("close", () => {
    closed = true;
  });

  const write = (frame: string): void => {
    if (closed) return;
    recording?.frames.push(frame);
    response.write(frame);
  };

  const send = (payload: unknown): void => {
    write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const sendChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: unknown,
  ): void => {
    send({
      id: identity.id,
      object: "chat.completion.chunk",
      created: identity.created,
      model: identity.model,
      choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
      ...(usage === undefined ? {} : { usage }),
    });
  };

  sendChunk({ role: "assistant", content: "" });
  let toolIndex = 0;
  let completed = false;
  let usage: unknown;

  try {
    for await (const event of events) {
      if (closed) return;
      if (event.type === "text.delta") {
        sendChunk({ content: event.text });
      } else if (event.type === "reasoning.delta") {
        sendChunk({ reasoning_content: event.text });
      } else if (event.type === "tool.call") {
        // Emitted whole: the runtime reports complete calls, so the gateway does
        // not invent fragment boundaries the client would have to reassemble.
        sendChunk({
          tool_calls: [
            {
              index: toolIndex,
              id: event.call.id,
              type: "function",
              function: { name: event.call.name, arguments: event.call.arguments },
            },
          ],
        });
        toolIndex += 1;
      } else if (event.type === "usage") {
        // Held back: it rides on the terminating chunk, never on a chunk of its own.
        usage = event.usage;
      } else if (event.type === "completed") {
        completed = true;
        // The turn ends either way; only the usage report is optional.
        sendChunk({}, event.finishReason, includeUsage ? usage : undefined);
      } else if (event.type === "failed") {
        throw new GatewayError(502, "server_error", event.error.code, event.error.message);
      }
    }
    if (closed) return;
    if (!completed) {
      // Never let a truncated turn look like a finished one.
      throw new GatewayError(502, "server_error", "runtime_incomplete", "The runtime ended without completing.");
    }
    write("data: [DONE]\n\n");
    response.end();
  } catch (error) {
    if (closed) return;
    // A stream that already started reports the failure in-band, then terminates.
    send(toClientError(error));
    write("data: [DONE]\n\n");
    response.end();
  }
}

/** Replays a recorded stream without touching the runtime. */
export function writeSseRecording(
  response: ServerResponse,
  recording: { headers: Record<string, string>; frames: string[] },
): void {
  response.writeHead(200, recording.headers);
  for (const frame of recording.frames) response.write(frame);
  response.end();
}
