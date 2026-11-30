/**
 * Explicit composition root for a real OpenAI-chat-compatible Pi provider.
 *
 * Nothing here reads credentials, settings, environment or model catalogs on its
 * own. A deployment passes every value; `piProviderOptionsFromEnv` only reads an
 * environment object that the caller handed in.
 */
import type { Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { AgentRuntime } from "../runtime.ts";
import { createPiRuntime, type PiRuntimeOptions, type PiServerTool } from "./pi.ts";

/** Deployment-supplied configuration. No field has an implicit source. */
export interface PiProviderOptions {
  /** Upstream model id, e.g. `gpt-4o-mini` or a provider-specific name. */
  modelId: string;
  /** OpenAI-chat-compatible base URL, e.g. `https://api.example.com/v1`. */
  baseUrl: string;
  /** Bearer credential for that endpoint. Passed in, never discovered. */
  apiKey: string;
  /** Where native sessions and routing metadata live. */
  storeDir: string;
  /** Server-owned system policy. */
  systemPrompt: string;
  /** Logical provider id recorded in Pi messages. Default: `gateway`. */
  provider?: string;
  /** Display name for the model. Default: the model id. */
  modelName?: string;
  /** Default: 128000. */
  contextWindow?: number;
  /** Default: 4096. */
  maxTokens?: number;
  /** Provider requests allowed per turn. Default: 8. */
  maxSteps?: number;
  /** Compaction policy; defaults to Pi's `DEFAULT_COMPACTION_SETTINGS`. */
  compaction?: PiRuntimeOptions["compaction"];
  /** Explicit server-owned tools. */
  serverTools?: PiServerTool[];
}

export interface PiProviderRuntime {
  runtime: AgentRuntime;
  model: Model<"openai-completions">;
}

const DEFAULT_PROVIDER = "gateway";
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 4_096;

function required(options: PiProviderOptions, key: "modelId" | "baseUrl" | "apiKey" | "storeDir" | "systemPrompt"): string {
  const value = options[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Pi provider option "${key}" is required.`);
  }
  return value;
}

function positiveInteger(value: number | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error(`Pi provider option "${name}" must be a positive integer.`);
  return value;
}

/** Builds the Pi model descriptor for an OpenAI-chat-compatible endpoint. */
export function openAiCompatibleModel(options: PiProviderOptions): Model<"openai-completions"> {
  const modelId = required(options, "modelId");
  const baseUrl = required(options, "baseUrl");
  return {
    id: modelId,
    name: options.modelName ?? modelId,
    api: "openai-completions",
    provider: options.provider ?? DEFAULT_PROVIDER,
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: positiveInteger(options.contextWindow, "contextWindow", DEFAULT_CONTEXT_WINDOW),
    maxTokens: positiveInteger(options.maxTokens, "maxTokens", DEFAULT_MAX_TOKENS),
    reasoning: false,
  };
}

/**
 * Creates the Pi runtime for one explicit upstream endpoint.
 *
 * The credential is injected into the stream options only; it never enters the
 * model descriptor, the session files or an error message.
 */
export function createPiProviderRuntime(options: PiProviderOptions): PiProviderRuntime {
  const apiKey = required(options, "apiKey");
  const model = openAiCompatibleModel(options);

  const streamFn: StreamFn = (requestModel, context, piOptions) =>
    streamSimple(requestModel as Model<"openai-completions">, context, { ...piOptions, apiKey });

  const runtime = createPiRuntime({
    model,
    streamFn,
    systemPrompt: required(options, "systemPrompt"),
    storeDir: required(options, "storeDir"),
    ...(options.maxSteps === undefined ? {} : { maxSteps: options.maxSteps }),
    ...(options.compaction === undefined ? {} : { compaction: options.compaction }),
    ...(options.serverTools === undefined ? {} : { serverTools: options.serverTools }),
  });

  return { runtime, model };
}

/** Environment variable names read by {@link piProviderOptionsFromEnv}. */
export const PI_PROVIDER_ENV = {
  modelId: "PI_MODEL_ID",
  baseUrl: "PI_BASE_URL",
  apiKey: "PI_API_KEY",
  storeDir: "PI_STORE_DIR",
  systemPrompt: "PI_SYSTEM_PROMPT",
  provider: "PI_PROVIDER",
  contextWindow: "PI_CONTEXT_WINDOW",
  maxTokens: "PI_MAX_TOKENS",
  maxSteps: "PI_MAX_STEPS",
} as const;

/**
 * Reads the deployment environment object the caller supplies.
 *
 * Errors name missing variables, never their values, so a failed startup cannot
 * leak a credential into logs.
 */
export function piProviderOptionsFromEnv(env: Record<string, string | undefined>): PiProviderOptions {
  const read = (name: string): string | undefined => {
    const value = env[name];
    return value !== undefined && value.trim().length > 0 ? value : undefined;
  };

  const missing = (["modelId", "baseUrl", "apiKey", "storeDir", "systemPrompt"] as const).filter(
    (key) => read(PI_PROVIDER_ENV[key]) === undefined,
  );
  if (missing.length > 0) {
    const names = missing.map((key) => PI_PROVIDER_ENV[key]).join(", ");
    throw new Error(`Missing Pi provider configuration: ${names}.`);
  }

  const number = (name: string): number | undefined => {
    const raw = read(name);
    if (raw === undefined) return undefined;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`Environment variable ${name} must be a positive integer.`);
    return parsed;
  };

  const provider = read(PI_PROVIDER_ENV.provider);
  const contextWindow = number(PI_PROVIDER_ENV.contextWindow);
  const maxTokens = number(PI_PROVIDER_ENV.maxTokens);
  const maxSteps = number(PI_PROVIDER_ENV.maxSteps);

  return {
    modelId: read(PI_PROVIDER_ENV.modelId)!,
    baseUrl: read(PI_PROVIDER_ENV.baseUrl)!,
    apiKey: read(PI_PROVIDER_ENV.apiKey)!,
    storeDir: read(PI_PROVIDER_ENV.storeDir)!,
    systemPrompt: read(PI_PROVIDER_ENV.systemPrompt)!,
    ...(provider === undefined ? {} : { provider }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
  };
}
