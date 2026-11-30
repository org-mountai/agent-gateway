import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { invalidRequest } from "./errors.ts";

export function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  writeJsonPayload(response, status, JSON.stringify(body), headers);
}

/** Writes an already serialized JSON body, so it can be recorded before sending. */
export function writeJsonPayload(
  response: ServerResponse,
  status: number,
  payload: string,
  headers: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  response.end(payload);
}

/** Reads a JSON body, rejecting oversize payloads before they are buffered whole. */
export async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = request.headers["content-length"];
  if (typeof declared === "string" && Number(declared) > maxBytes) {
    throw invalidRequest("Request body is too large.", null, "body_too_large");
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > maxBytes) throw invalidRequest("Request body is too large.", null, "body_too_large");
    chunks.push(buffer);
  }

  if (size === 0) throw invalidRequest("Request body must be a JSON object.", null, "invalid_json");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw invalidRequest("Request body must be valid JSON.", null, "invalid_json");
  }
}

/** Non-sensitive identifier used for diagnostics. */
export function newRequestId(): string {
  return `req_${randomUUID()}`;
}

/** Identifier handed to a client that did not supply its own conversation id. */
export function newConversationId(): string {
  return `conv_${randomUUID()}`;
}
