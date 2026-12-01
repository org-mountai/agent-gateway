/**
 * Fake upstream model built on Pi's own faux provider.
 *
 * The response factory sees the exact transcript Pi sends to the provider, so a
 * test can assert what the model was asked to continue from — not what the
 * adapter claims it did. No network, no credential, no provider key.
 */
import {
  createModels,
  fauxProvider,
  type AssistantMessage,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai";

export type UpstreamStep = AssistantMessage | ((transcript: Message[]) => AssistantMessage);

export interface FauxUpstreamOptions {
  /** Slow the streamed response down so a test can abort mid-flight. */
  tokensPerSecond?: number;
  tokenSize?: { min?: number; max?: number };
  /** Small windows make the compaction policy trigger deterministically. */
  contextWindow?: number;
}

export interface FauxUpstream {
  model: Model<any>;
  streamFn: StreamFn;
  /** Every transcript the model was asked to complete, in order. */
  readonly seen: Message[][];
  /** The options Pi passed for each request, in order. */
  readonly seenOptions: (SimpleStreamOptions | undefined)[];
  /** Provider requests so far. More than one turn means Pi looped again. */
  readonly callCount: number;
}

export function createFauxUpstream(steps: UpstreamStep[], options: FauxUpstreamOptions = {}): FauxUpstream {
  const faux = fauxProvider({
    models: [
      {
        id: "fake-upstream",
        name: "Fake upstream",
        contextWindow: options.contextWindow ?? 128_000,
        maxTokens: 4_096,
      },
    ],
    ...(options.tokensPerSecond === undefined ? {} : { tokensPerSecond: options.tokensPerSecond }),
    ...(options.tokenSize === undefined ? {} : { tokenSize: options.tokenSize }),
  });
  const models = createModels();
  models.setProvider(faux.provider);

  const seen: Message[][] = [];
  const seenOptions: (SimpleStreamOptions | undefined)[] = [];
  faux.setResponses(
    steps.map((step) => (context: { messages: Message[] }, requestOptions: SimpleStreamOptions | undefined) => {
      const transcript = structuredClone(context.messages);
      seen.push(transcript);
      seenOptions.push(requestOptions);
      return typeof step === "function" ? step(transcript) : structuredClone(step);
    }),
  );

  return {
    model: faux.getModel(),
    streamFn: models.streamSimple.bind(models) as StreamFn,
    seen,
    seenOptions,
    get callCount() {
      return faux.state.callCount;
    },
  };
}

export { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

/** A private, throwaway store for native sessions and routing metadata. */
export function tempStore(): string {
  return mkdtempSync(join(tmpdir(), "agent-gateway-pi-"));
}

/** Reads every native session entry the adapter wrote under a store directory. */
export function readSessionEntries(storeDir: string): Record<string, unknown>[] {
  const conversations = join(storeDir, "conversations");
  if (!existsSync(conversations)) return [];
  const entries: Record<string, unknown>[] = [];
  for (const conversation of readdirSync(conversations)) {
    const sessions = join(conversations, conversation, "sessions");
    if (!existsSync(sessions)) continue;
    for (const file of readdirSync(sessions)) {
      if (!file.endsWith(".jsonl")) continue;
      for (const line of readFileSync(join(sessions, file), "utf8").split("\n")) {
        if (line.trim().length === 0) continue;
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (entry["type"] === "session") continue;
        entries.push(entry);
      }
    }
  }
  return entries;
}

/** Reads the native message entries the adapter wrote under a store directory. */
export function readSessionMessages(storeDir: string): {
  role: string;
  content: unknown;
  toolCallId?: string;
  isError?: boolean;
  toolCalls?: string[];
}[] {
  const conversations = join(storeDir, "conversations");
  if (!existsSync(conversations)) return [];
  const files: string[] = [];
  for (const conversation of readdirSync(conversations)) {
    const sessions = join(conversations, conversation, "sessions");
    if (!existsSync(sessions)) continue;
    for (const file of readdirSync(sessions)) {
      if (file.endsWith(".jsonl")) files.push(join(sessions, file));
    }
  }

  const messages: ReturnType<typeof readSessionMessages> = [];
  for (const file of files) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim().length === 0) continue;
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry["type"] !== "message") continue;
      const message = entry["message"] as Record<string, unknown>;
      const content = Array.isArray(message["content"]) ? (message["content"] as Record<string, unknown>[]) : [];
      messages.push({
        role: String(message["role"]),
        content: message["content"],
        ...(typeof message["toolCallId"] === "string" ? { toolCallId: message["toolCallId"] } : {}),
        ...(typeof message["isError"] === "boolean" ? { isError: message["isError"] } : {}),
        ...(content.some((block) => block["type"] === "toolCall")
          ? { toolCalls: content.filter((block) => block["type"] === "toolCall").map((block) => String(block["id"])) }
          : {}),
      });
    }
  }
  return messages;
}

/**
 * A faux upstream behind Pi's own `ModelRuntime`, for sessions created through
 * `createAgentSession` (Schritt A). The factory-based `createFauxUpstream` above
 * injects a stream function into a hand-built `Agent`; a native session fixes
 * that function to the model runtime, so the provider has to be registered there.
 */
export interface NativeFauxUpstream {
  model: Model<any>;
  modelRuntime: Awaited<ReturnType<typeof import("@earendil-works/pi-coding-agent").ModelRuntime.create>>;
  /** Every transcript the model was asked to complete, in order. */
  readonly seen: Message[][];
  /** The tools declared to the model per request, resolved like a provider does. */
  readonly seenTools: string[][];
  /** The streaming options Pi passed per request (sampling, tool choice). */
  readonly seenOptions: (SimpleStreamOptions | undefined)[];
  /** Provider requests so far. More than one means Pi looped again. */
  readonly callCount: number;
}

export async function createNativeFauxUpstream(
  steps: UpstreamStep[],
  options: FauxUpstreamOptions & { agentDir: string },
): Promise<NativeFauxUpstream> {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const faux = fauxProvider({
    models: [
      {
        id: "fake-upstream",
        name: "Fake upstream",
        contextWindow: options.contextWindow ?? 128_000,
        maxTokens: 4_096,
      },
    ],
    ...(options.tokensPerSecond === undefined ? {} : { tokensPerSecond: options.tokensPerSecond }),
    ...(options.tokenSize === undefined ? {} : { tokenSize: options.tokenSize }),
  });

  const seen: Message[][] = [];
  const seenTools: string[][] = [];
  const seenOptions: (SimpleStreamOptions | undefined)[] = [];
  faux.setResponses(
    steps.map((step) => (context: { messages: Message[] }, options?: SimpleStreamOptions) => {
      seenOptions.push(options);
      const transcript = structuredClone(context.messages);
      seen.push(transcript);
      // Tools travel in the transcript's system messages; this is how a real
      // provider renders the declaration it must send.
      seenTools.push(getCurrentTools(transcript).map((tool) => tool.name));
      return typeof step === "function" ? step(transcript) : structuredClone(step);
    }),
  );

  const modelRuntime = await ModelRuntime.create({
    authPath: join(options.agentDir, "auth.json"),
    modelsPath: join(options.agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);

  return {
    model: faux.getModel(),
    modelRuntime,
    seen,
    seenTools,
    seenOptions,
    get callCount() {
      return faux.state.callCount;
    },
  };
}
