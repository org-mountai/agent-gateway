#!/usr/bin/env node
/**
 * Standalone reference client.
 *
 * It exists to prove the contract from the other side: an ordinary Chat
 * Completions client keeps its own agent loop and executes its own tools. It can
 * record a transcript and replay it later without a gateway.
 *
 * Credentials are read from the environment only (`AGENT_GATEWAY_TOKEN`) and are
 * never written into a transcript.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

export interface ReferenceClientOptions {
  baseUrl: string;
  credential: string;
  model: string;
  conversationId?: string;
  deviceId?: string;
  fetchImpl?: typeof fetch;
}

export interface ChatMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters?: unknown };
}

export interface ChatTurn {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  stream?: boolean;
}

export interface TurnOutcome {
  status: number;
  text: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  requestId: string | null;
  conversationId: string | null;
  /** Raw SSE frames, kept so a replay is byte-identical. */
  frames: string[];
}

export interface TranscriptTurn {
  request: { model: string; stream: boolean; messages: ChatMessage[]; tools?: ToolDefinition[] };
  response: TurnOutcome;
}

export interface Transcript {
  version: 1;
  model: string;
  conversationId: string | null;
  turns: TranscriptTurn[];
}

/** Executes a client tool locally. The gateway never sees this function. */
export type ToolHandler = (args: Record<string, unknown>) => string;

export class ReferenceClient {
  readonly #options: ReferenceClientOptions;
  readonly #fetch: typeof fetch;
  readonly #turns: TranscriptTurn[] = [];
  #conversationId: string | null;

  constructor(options: ReferenceClientOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#conversationId = options.conversationId ?? null;
  }

  get conversationId(): string | null {
    return this.#conversationId;
  }

  async chat(turn: ChatTurn): Promise<TurnOutcome> {
    const stream = turn.stream ?? false;
    const body: Record<string, unknown> = {
      model: this.#options.model,
      stream,
      messages: turn.messages,
      ...(turn.tools === undefined ? {} : { tools: turn.tools }),
    };

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#options.credential}`,
      "content-type": "application/json",
    };
    if (this.#conversationId !== null) headers["x-agent-conversation-id"] = this.#conversationId;
    if (this.#options.deviceId !== undefined) headers["x-agent-device-id"] = this.#options.deviceId;

    const response = await this.#fetch(`${this.#options.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    const outcome: TurnOutcome = {
      status: response.status,
      text: "",
      toolCalls: [],
      finishReason: null,
      requestId: response.headers.get("x-agent-request-id"),
      conversationId: response.headers.get("x-agent-conversation-id"),
      frames: [],
    };
    if (outcome.conversationId !== null) this.#conversationId = outcome.conversationId;

    if (!response.ok) {
      outcome.text = await response.text();
      this.#record(body, outcome);
      return outcome;
    }

    if (stream && response.headers.get("content-type")?.startsWith("text/event-stream")) {
      applyStream(outcome, await readFrames(response));
    } else {
      applyJson(outcome, (await response.json()) as CompletionBody);
    }

    this.#record(body, outcome);
    return outcome;
  }

  /**
   * Runs the ordinary client agent loop: while the runtime asks for client tools,
   * execute them here, locally, and send the results back.
   */
  async runToolLoop(turn: ChatTurn, handlers: Record<string, ToolHandler>, maxSteps = 4): Promise<TurnOutcome[]> {
    const messages = [...turn.messages];
    const outcomes: TurnOutcome[] = [];

    for (let step = 0; step < maxSteps; step += 1) {
      const outcome = await this.chat({ ...turn, messages });
      outcomes.push(outcome);
      if (outcome.toolCalls.length === 0) return outcomes;

      messages.push({ role: "assistant", content: null, tool_calls: outcome.toolCalls });
      for (const call of outcome.toolCalls) {
        const handler = handlers[call.function.name];
        const args = call.function.arguments.length === 0 ? {} : (JSON.parse(call.function.arguments) as Record<string, unknown>);
        const result = handler === undefined ? `error: unknown tool ${call.function.name}` : handler(args);
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
    }

    return outcomes;
  }

  transcript(): Transcript {
    return {
      version: 1,
      model: this.#options.model,
      conversationId: this.#conversationId,
      turns: this.#turns,
    };
  }

  save(path: string): Transcript {
    const transcript = this.transcript();
    writeFileSync(path, `${JSON.stringify(transcript, null, 2)}\n`, "utf8");
    return transcript;
  }

  #record(body: Record<string, unknown>, outcome: TurnOutcome): void {
    this.#turns.push({
      request: body as unknown as TranscriptTurn["request"],
      // The authorization header is deliberately not part of a transcript.
      response: outcome,
    });
  }
}

export function loadTranscript(path: string): Transcript {
  return JSON.parse(readFileSync(path, "utf8")) as Transcript;
}

/** Replays a recording offline: same outcomes, no network, no gateway. */
export function replayTranscript(transcript: Transcript): TurnOutcome[] {
  return transcript.turns.map((turn) => turn.response);
}

interface CompletionBody {
  choices: {
    finish_reason: string | null;
    message: { content: string | null; tool_calls?: ToolCall[] };
  }[];
}

function applyJson(outcome: TurnOutcome, body: CompletionBody): void {
  const choice = body.choices[0];
  outcome.text = choice?.message.content ?? "";
  outcome.toolCalls = choice?.message.tool_calls ?? [];
  outcome.finishReason = choice?.finish_reason ?? null;
}

/** Applies SSE frames: text deltas accumulate, tool calls assemble by index. */
function applyStream(outcome: TurnOutcome, frames: string[]): void {
  outcome.frames = frames;
  const toolCalls = new Map<number, ToolCall>();
  const text: string[] = [];

  for (const frame of frames) {
    if (frame === "[DONE]") continue;
    const chunk = JSON.parse(frame) as {
      error?: { message: string };
      choices?: {
        finish_reason: string | null;
        delta: {
          content?: string | null;
          tool_calls?: { index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }[];
        };
      }[];
    };
    if (chunk.error) {
      outcome.text = chunk.error.message;
      continue;
    }
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.delta.content) text.push(choice.delta.content);
    for (const fragment of choice.delta.tool_calls ?? []) {
      const current = toolCalls.get(fragment.index) ?? {
        id: "",
        type: "function" as const,
        function: { name: "", arguments: "" },
      };
      current.id += fragment.id ?? "";
      current.type = (fragment.type as "function" | undefined) ?? current.type;
      current.function.name += fragment.function?.name ?? "";
      current.function.arguments += fragment.function?.arguments ?? "";
      toolCalls.set(fragment.index, current);
    }
    if (choice.finish_reason !== null) outcome.finishReason = choice.finish_reason;
  }

  outcome.text = text.join("");
  outcome.toolCalls = [...toolCalls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call);
}

async function readFrames(response: Response): Promise<string[]> {
  const frames: string[] = [];
  const decoder = new TextDecoder();
  let buffer = "";

  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = raw
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data.length > 0) frames.push(data);
      boundary = buffer.indexOf("\n\n");
    }
  }

  return frames;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      model: { type: "string", default: "assistant" },
      message: { type: "string" },
      conversation: { type: "string" },
      device: { type: "string" },
      stream: { type: "boolean", default: false },
      tool: { type: "string", multiple: true },
      record: { type: "string" },
      replay: { type: "string" },
    },
  });

  if (values.replay !== undefined) {
    const transcript = loadTranscript(values.replay);
    for (const [index, outcome] of replayTranscript(transcript).entries()) {
      process.stdout.write(`turn ${index + 1}: ${outcome.text || `${outcome.toolCalls.length} tool call(s)`}\n`);
    }
    return;
  }

  const credential = process.env["AGENT_GATEWAY_TOKEN"];
  if (credential === undefined || credential.length === 0) {
    throw new Error("AGENT_GATEWAY_TOKEN must be set; credentials are never passed as arguments.");
  }
  if (values.url === undefined || values.message === undefined) {
    throw new Error("--url and --message are required");
  }

  const client = new ReferenceClient({
    baseUrl: values.url,
    credential,
    model: values.model,
    ...(values.conversation === undefined ? {} : { conversationId: values.conversation }),
    ...(values.device === undefined ? {} : { deviceId: values.device }),
  });

  const tools: ToolDefinition[] | undefined = values.tool?.map((name) => ({
    type: "function",
    function: { name, parameters: { type: "object", properties: {} } },
  }));

  const outcomes = await client.runToolLoop(
    {
      messages: [{ role: "user", content: values.message }],
      ...(tools === undefined ? {} : { tools }),
      stream: values.stream,
    },
    {
      // A reference tool: constant, harmless, executed on this side only.
      device_time: () => new Date("2026-11-30T00:00:00Z").toISOString(),
    },
  );

  const last = outcomes.at(-1);
  process.stdout.write(`${last?.text ?? ""}\n`);
  const calls = outcomes.flatMap((outcome) => outcome.toolCalls);
  if (calls.length > 0) {
    process.stdout.write(`tool calls executed locally: ${calls.map((call) => call.function.name).join(", ")}\n`);
  }
  if (values.record !== undefined) {
    client.save(values.record);
    process.stdout.write(`transcript: ${values.record}\n`);
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
