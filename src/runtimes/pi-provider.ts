/**
 * Explicit composition root for a real OpenAI-chat-compatible Pi provider.
 *
 * Nothing here reads credentials, settings, environment or model catalogs on its
 * own. A deployment passes every value; `piProviderOptionsFromEnv` only reads an
 * environment object that the caller handed in.
 */
import { readFileSync } from "node:fs";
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
  /**
   * Server-owned system policy, inline.
   *
   * Exactly one of {@link systemPrompt} and {@link systemPromptFile} is required.
   * The inline form is a single line: an environment file cannot carry newlines,
   * so a curated multi-paragraph policy belongs in a file.
   */
  systemPrompt?: string;
  /** Server-owned system policy, read from this file at startup. Never hot-reloaded. */
  systemPromptFile?: string;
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

function required(options: PiProviderOptions, key: "modelId" | "baseUrl" | "apiKey" | "storeDir"): string {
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

/** Neutral name for the prompt file, independent of any one provider. */
export const SYSTEM_PROMPT_FILE_ENV = "AGENT_GATEWAY_SYSTEM_PROMPT_FILE";

/** Upper bound for a prompt file. A policy larger than this is a mistake. */
export const MAX_SYSTEM_PROMPT_BYTES = 64 * 1024;

/**
 * Reads the server-owned policy from a file the operator owns.
 *
 * Startup only: there is no watcher and no reload, so the prompt a running
 * process uses is the one it validated at start. Errors name the variable, never
 * the path and never the content.
 */
export function readSystemPromptFile(path: string): string {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch {
    throw new Error(`${SYSTEM_PROMPT_FILE_ENV} points to a file that cannot be read.`);
  }
  if (raw.byteLength > MAX_SYSTEM_PROMPT_BYTES) {
    throw new Error(`${SYSTEM_PROMPT_FILE_ENV} must not exceed ${MAX_SYSTEM_PROMPT_BYTES} bytes.`);
  }
  const text = raw.toString("utf8");
  if (text.trim().length === 0) {
    throw new Error(`${SYSTEM_PROMPT_FILE_ENV} is empty; the deployment must state a policy.`);
  }
  return text;
}

/**
 * The one error for "the prompt is ambiguous or absent".
 *
 * It names the option and the variable for both sources: an embedding sets the
 * option, an operator sets the variable, and neither should have to translate.
 */
function promptSourceError(verb: "Set one of" | "Set exactly one of"): Error {
  return new Error(
    `${verb} "systemPrompt" (${PI_PROVIDER_ENV.systemPrompt}) and "systemPromptFile" (${SYSTEM_PROMPT_FILE_ENV}).`,
  );
}

/**
 * Resolves the one server-owned policy this deployment has.
 *
 * Two sources are refused instead of ranked: a deployment that sets both has not
 * decided which policy is in force, and guessing would hide that.
 */
function resolveSystemPrompt(options: PiProviderOptions): string {
  const inline =
    typeof options.systemPrompt === "string" && options.systemPrompt.trim().length > 0 ? options.systemPrompt : undefined;
  const file =
    typeof options.systemPromptFile === "string" && options.systemPromptFile.trim().length > 0
      ? options.systemPromptFile
      : undefined;

  if (inline !== undefined && file !== undefined) {
    throw promptSourceError("Set exactly one of");
  }
  if (inline !== undefined) return inline;
  if (file !== undefined) return readSystemPromptFile(file);
  throw promptSourceError("Set one of");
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
    systemPrompt: resolveSystemPrompt(options),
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
  systemPromptFile: SYSTEM_PROMPT_FILE_ENV,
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

  const missing = (["modelId", "baseUrl", "apiKey", "storeDir"] as const).filter(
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
  const systemPrompt = read(PI_PROVIDER_ENV.systemPrompt);
  const systemPromptFile = read(PI_PROVIDER_ENV.systemPromptFile);
  if (systemPrompt !== undefined && systemPromptFile !== undefined) {
    throw promptSourceError("Set exactly one of");
  }
  if (systemPrompt === undefined && systemPromptFile === undefined) {
    throw promptSourceError("Set one of");
  }

  return {
    modelId: read(PI_PROVIDER_ENV.modelId)!,
    baseUrl: read(PI_PROVIDER_ENV.baseUrl)!,
    apiKey: read(PI_PROVIDER_ENV.apiKey)!,
    storeDir: read(PI_PROVIDER_ENV.storeDir)!,
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(systemPromptFile === undefined ? {} : { systemPromptFile }),
    ...(provider === undefined ? {} : { provider }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxSteps === undefined ? {} : { maxSteps }),
  };
}
