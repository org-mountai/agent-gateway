import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { authenticate, type Principal } from "./auth.ts";
import { parseChatRequest, type ChatRequest } from "./chat/request.ts";
import type { ClientToolDefinition } from "./runtime.ts";
import { toCompletion, newCompletionId } from "./chat/json.ts";
import { writeSseRecording, writeSseStream, type SseRecording } from "./chat/sse.ts";
import { toolResultIds, toolResultMismatch, validateToolResults } from "./chat/pending.ts";
import { collectTurn, runTurn, trackTurn, type TurnTracker } from "./chat/turn.ts";
import { ConversationStore } from "./conversations.ts";
import type { GatewayConfig, LogicalModelConfig } from "./config.ts";
import { GatewayError, conflict, invalidRequest, notFound, toClientError } from "./errors.ts";
import {
  newConversationId,
  newRequestId,
  readJsonBody,
  writeJson,
  writeJsonPayload,
} from "./http.ts";
import { IdempotencyStore, fingerprintOf, type RecordedResponse } from "./idempotency.ts";
import { DEFAULT_LIMITS, type GatewayLimits } from "./limits.ts";

export interface ListenOptions {
  host?: string;
  port?: number;
}

export interface Gateway {
  /** HTTP handler, exposed so a deployment can mount it behind its own server. */
  handler(request: IncomingMessage, response: ServerResponse): void;
  listen(options?: ListenOptions): Promise<{ url: string }>;
  close(): Promise<void>;
}

interface Runtime {
  config: GatewayConfig;
  limits: GatewayLimits;
  conversations: ConversationStore;
  idempotency: IdempotencyStore;
}

export function createGateway(config: GatewayConfig): Gateway {
  assertConfig(config);
  const runtime: Runtime = {
    config,
    limits: { ...DEFAULT_LIMITS, ...config.limits },
    conversations: new ConversationStore(config.runtime),
    idempotency: new IdempotencyStore(),
  };
  const handler = createHandler(runtime);
  let server: Server | undefined;

  return {
    handler,
    async listen({ host = "127.0.0.1", port = 0 }: ListenOptions = {}) {
      if (server) throw new Error("gateway is already listening");
      const listening = createServer(handler);
      await new Promise<void>((resolve, reject) => {
        listening.once("error", reject);
        listening.listen(port, host, () => resolve());
      });
      server = listening;
      const address = listening.address() as AddressInfo;
      return { url: `http://${host}:${address.port}` };
    },
    async close() {
      const listening = server;
      if (!listening) return;
      server = undefined;
      await new Promise<void>((resolve) => {
        listening.close(() => resolve());
        listening.closeAllConnections();
      });
      await runtime.conversations.disposeAll();
    },
  };
}

function createHandler(runtime: Runtime) {
  return (request: IncomingMessage, response: ServerResponse): void => {
    void handleRequest(runtime, request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      const status = error instanceof GatewayError ? error.status : 500;
      writeJson(response, status, toClientError(error));
    });
  };
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

/** Configuration ids end up in conversation keys and logs, so they stay simple. */
function assertConfig(config: GatewayConfig): void {
  for (const principal of config.principals) {
    if (!SAFE_ID.test(principal.id)) {
      throw new Error(`Invalid principal id ${JSON.stringify(principal.id)}: use letters, digits, ".", "_" or "-".`);
    }
    if (principal.credential.length === 0) {
      throw new Error(`Principal ${JSON.stringify(principal.id)} has an empty credential.`);
    }
  }
  for (const model of config.models) {
    if (!SAFE_ID.test(model.id)) {
      throw new Error(`Invalid model id ${JSON.stringify(model.id)}: use letters, digits, ".", "_" or "-".`);
    }
  }
}

async function handleRequest(
  runtime: Runtime,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://gateway.invalid");
  const method = request.method ?? "GET";

  if (method === "GET" && url.pathname === "/healthz") {
    writeJson(response, 200, { status: "ok", version: runtime.config.version });
    return;
  }

  if (method === "GET" && url.pathname === "/v1/models") {
    const principal = authenticate(request, runtime.config);
    writeJson(response, 200, {
      object: "list",
      data: enabledModels(runtime.config, principal).map(toWireModel),
    });
    return;
  }

  if (method === "POST" && url.pathname === "/v1/chat/completions") {
    await handleCompletion(runtime, request, response);
    return;
  }

  throw notFound(`No route for ${method} ${url.pathname}.`);
}

async function handleCompletion(
  runtime: Runtime,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const principal = authenticate(request, runtime.config);
  const body = await readJsonBody(request, runtime.limits.maxBodyBytes);
  const chat = parseChatRequest(body, runtime.limits);
  const model = enabledModels(runtime.config, principal).find((candidate) => candidate.id === chat.model);
  if (!model) {
    throw new GatewayError(404, "not_found_error", "model_not_found", `Model "${chat.model}" is not available.`, "model");
  }

  // Before idempotency and before any runtime work: an ambiguous owner is a
  // request error, not a server failure discovered halfway through a turn. A
  // runtime that discovers its tools contributes its reserved names here, so the
  // same 400 covers both the static configuration and the session's own registry.
  const discovered = runtime.config.runtime.reservedToolNames;
  const reservedToolNames = [
    ...(runtime.config.serverToolNames ?? []),
    ...(discovered === undefined ? [] : await discovered.call(runtime.config.runtime)),
  ];
  assertNoServerToolCollision(chat.clientTools, reservedToolNames);

  const requestId = boundedHeader(request, "x-agent-request-id") ?? newRequestId();
  const requestedConversationId = boundedHeader(request, "x-agent-conversation-id");
  const toolCallIds = toolResultIds(chat.messages);
  const deviceId = boundedHeader(request, "x-agent-device-id");

  // A repeated logical request replays what it produced once, and never runs twice.
  const idempotencyKey = boundedHeader(request, "idempotency-key");
  const scope = idempotencyKey === undefined ? undefined : `${principal.id}:${idempotencyKey}`;
  if (scope !== undefined) {
    const outcome = runtime.idempotency.begin(scope, fingerprintOf({ ...chat, model: model.id }));
    if (outcome.kind === "conflict") {
      throw conflict("This idempotency key was already used for a different request.", "idempotency_conflict");
    }
    if (outcome.kind === "in_progress") {
      throw conflict("A request with this idempotency key is still in progress.", "request_in_progress");
    }
    if (outcome.kind === "replay") {
      const recorded = outcome.response;
      if (recorded.frames !== undefined) {
        writeSseRecording(response, { headers: recorded.headers, frames: recorded.frames });
      } else {
        writeJsonPayload(response, recorded.status, recorded.body ?? "{}", recorded.headers);
      }
      return;
    }
  }

  try {
    // Resolved inside the guarded block: a replay never reaches this, and a
    // refusal here must release the idempotency key like any other failure.
    const conversationId = await resolveConversationId({
      runtime,
      principal,
      model,
      requested: requestedConversationId,
      toolCallIds,
    });

    await runCompletion({
      runtime,
      response,
      principal,
      model,
      chat,
      requestId,
      conversationId,
      deviceId,
      scope,
    });
  } catch (error) {
    if (scope !== undefined) runtime.idempotency.forget(scope);
    throw error;
  }
}

interface CompletionInput {
  runtime: Runtime;
  response: ServerResponse;
  principal: Principal;
  model: LogicalModelConfig;
  chat: ChatRequest;
  requestId: string;
  conversationId: string;
  deviceId: string | undefined;
  scope: string | undefined;
}

/**
 * Which conversation this request belongs to.
 *
 * An explicit `X-Agent-Conversation-Id` is authoritative and keeps the strict
 * path, no fallback. Without it, a transcript that answers tool calls may name its
 * conversation by the call ids the gateway handed out — but only inside the
 * authenticated principal and logical model, and only when exactly one open
 * conversation is waiting for exactly that set. Zero candidates and several
 * candidates are both refused: the gateway never guesses a branch.
 *
 * The tool ids locate a conversation; they never authenticate one. The bearer
 * credential was checked before this function ran, and no candidate from another
 * principal or model is ever inspected.
 */
async function resolveConversationId(input: {
  runtime: Runtime;
  principal: Principal;
  model: LogicalModelConfig;
  requested: string | undefined;
  toolCallIds: string[];
}): Promise<string> {
  const { runtime, principal, model, requested, toolCallIds } = input;
  if (requested !== undefined) return requested;
  if (toolCallIds.length === 0) return newConversationId();

  // Memory first, then whatever the runtime persisted: a conversation that
  // survived a restart is not in the map, and the client that answers its call
  // sends no conversation header.
  const matched = await runtime.conversations.resolveWaiting(
    { principalId: principal.id, modelId: model.id },
    toolCallIds,
  );
  if (matched.length > 1) {
    throw conflict(
      "More than one conversation is waiting for these tool results; send X-Agent-Conversation-Id.",
      "ambiguous_tool_result",
    );
  }

  const only = matched[0];
  if (only === undefined) {
    // Rejected before any conversation is opened: a result that answers nothing
    // must not leave a new native session behind.
    throw toolResultMismatch("The request carries tool results but no client tool call is pending.");
  }
  return only;
}

async function runCompletion(input: CompletionInput): Promise<void> {
  const { runtime, response, principal, model, chat, requestId, conversationId, deviceId, scope } = input;

  // One turn at a time per conversation; a racing request is rejected, not queued.
  const { entry, lease } = await runtime.conversations.beginTurn({
    principalId: principal.id,
    modelId: model.id,
    clientConversationId: conversationId,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new GatewayError(504, "server_error", "request_timeout", "The request exceeded its time budget."),
    );
  }, runtime.limits.requestTimeoutMs);

  try {
    // A restarted gateway has no in-memory pending record; the runtime may still
    // know the call. Validation stays here either way.
    if (entry.pendingToolCalls.length === 0 && entry.conversation.pendingToolCalls !== undefined) {
      entry.pendingToolCalls = await entry.conversation.pendingToolCalls();
    }

    // Reject a result that answers nothing before any runtime work starts.
    validateToolResults(chat.messages, entry.pendingToolCalls);
    entry.pendingToolCalls = [];

    response.on("close", () => {
      if (response.writableFinished) return;
      controller.abort(
        new GatewayError(499, "server_error", "client_closed", "The client closed the connection."),
      );
    });

    const tracker: TurnTracker = { toolCalls: [] };
    const events = trackTurn(
      runTurn(
        entry.conversation,
        {
          messages: chat.messages,
          clientTools: chat.clientTools,
          requestId,
          ...(deviceId === undefined ? {} : { deviceId }),
          ...(chat.maxTokens === undefined ? {} : { maxTokens: chat.maxTokens }),
          ...(chat.temperature === undefined ? {} : { temperature: chat.temperature }),
          ...(chat.reasoningEffort === undefined ? {} : { reasoningEffort: chat.reasoningEffort }),
          ...(chat.toolChoice === undefined ? {} : { toolChoice: chat.toolChoice }),
        },
        controller.signal,
      ),
      tracker,
    );

    const identity = {
      id: newCompletionId(),
      model: model.id,
      created: Math.floor(Date.now() / 1000),
    };
    const headers = responseHeaders(requestId, conversationId);

    if (chat.stream) {
      const recording: SseRecording | undefined = scope === undefined ? undefined : { headers: {}, frames: [] };
      await writeSseStream(response, identity, events, headers, {
        ...(recording === undefined ? {} : { recording }),
        // Documented default: a client that never sends stream_options keeps
        // receiving usage on the terminating chunk.
        includeUsage: chat.includeUsage ?? true,
      });
      entry.pendingToolCalls = tracker.finishReason === "tool_calls" ? tracker.toolCalls : [];
      if (scope !== undefined && recording !== undefined && tracker.finishReason !== undefined) {
        runtime.idempotency.complete(scope, {
          status: 200,
          headers: recording.headers,
          frames: recording.frames,
        });
      }
      return;
    }

    const turn = await collectTurn(events);
    entry.pendingToolCalls = turn.finishReason === "tool_calls" ? turn.toolCalls : [];

    const payload = JSON.stringify(toCompletion(identity, turn));
    if (scope !== undefined) {
      const recorded: RecordedResponse = { status: 200, headers, body: payload };
      runtime.idempotency.complete(scope, recorded);
    }
    writeJsonPayload(response, 200, payload, headers);
  } catch (error) {
    // The gateway owns the cancellation reason; a runtime-specific abort error
    // must not turn a stated 504 timeout (or 499 client close) into a 502.
    if (controller.signal.aborted && controller.signal.reason instanceof GatewayError) {
      throw controller.signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    lease.release();
  }
}

/**
 * Refuses a client tool that would share its name with a server tool.
 *
 * Only the colliding name is echoed — the client sent it, so it learns nothing
 * new — and the parameter points at the exact entry the client can fix.
 */
function assertNoServerToolCollision(
  clientTools: readonly ClientToolDefinition[],
  reserved: readonly string[] | undefined,
): void {
  if (reserved === undefined || reserved.length === 0) return;
  const names = new Set(reserved);
  for (const [index, tool] of clientTools.entries()) {
    if (!names.has(tool.name)) continue;
    throw new GatewayError(
      400,
      "invalid_request_error",
      "tool_name_conflict",
      `Tool name "${tool.name}" is reserved by the server.`,
      `tools[${index}].function.name`,
    );
  }
}

function enabledModels(config: GatewayConfig, principal: Principal): LogicalModelConfig[] {
  return config.models.filter((model) => principal.models.includes(model.id));
}

function responseHeaders(requestId: string, conversationId: string): Record<string, string> {
  return {
    "x-agent-request-id": requestId,
    "x-agent-conversation-id": conversationId,
  };
}

function boundedHeader(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name];
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string" || value.length === 0) {
    throw invalidRequest(`Header "${name}" is empty.`, name, "invalid_header");
  }
  if (value.length > DEFAULT_LIMITS.maxHeaderIdLength) {
    throw invalidRequest(`Header "${name}" is too long.`, name, "invalid_header");
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(value)) {
    throw invalidRequest(`Header "${name}" contains unsupported characters.`, name, "invalid_header");
  }
  return value;
}

function toWireModel(model: LogicalModelConfig) {
  return {
    id: model.id,
    object: "model" as const,
    created: 0,
    owned_by: model.ownedBy ?? "agent-gateway",
  };
}
