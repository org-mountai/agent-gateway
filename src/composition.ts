/**
 * Development composition root for `npm start`.
 *
 * The default is still the deterministic fake runtime. A real Pi provider is
 * only composed when the deployment asks for it explicitly with
 * `AGENT_GATEWAY_RUNTIME=pi`; there is no automatic credential, settings or
 * catalog discovery, and no error message ever contains a value.
 *
 * This is a local development entrypoint, not a production deployment recipe.
 */
import type { GatewayConfig } from "./config.ts";
import { createFakeRuntime } from "./runtimes/fake.ts";
import { createPiProviderRuntime, piProviderOptionsFromEnv } from "./runtimes/pi-provider.ts";

/** Non-sensitive build identifier reported by `GET /healthz`. */
export const VERSION = "0.1.0";

/** Selects which runtime this process composes. Anything else is a startup error. */
export const RUNTIME_ENV = "AGENT_GATEWAY_RUNTIME";
export const RUNTIMES = ["fake", "pi"] as const;
export type RuntimeKind = (typeof RUNTIMES)[number];

export interface Composition {
  config: GatewayConfig;
  /** Which runtime was composed; reported on stdout as its only startup fact. */
  runtime: RuntimeKind;
}

function present(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = present(env[name]);
  if (value === undefined) {
    throw new Error(`${name} must be set. Credentials are never read from files or arguments.`);
  }
  return value;
}

/** Defaults to `fake`, so an unconfigured start can never reach a real model. */
export function parseRuntimeKind(raw: string | undefined): RuntimeKind {
  const value = present(raw);
  if (value === undefined) return "fake";
  for (const candidate of RUNTIMES) {
    if (value === candidate) return candidate;
  }
  throw new Error(`${RUNTIME_ENV} must be one of: ${RUNTIMES.join(", ")}. Got ${JSON.stringify(value)}.`);
}

/**
 * Builds the gateway configuration from an environment object the caller owns.
 *
 * `pi` requires exactly the variables `piProviderOptionsFromEnv` reads; nothing
 * is defaulted to an ambient credential and the upstream key never becomes a
 * client credential.
 */
export function composeGateway(env: Record<string, string | undefined> = process.env): Composition {
  const runtime = parseRuntimeKind(env[RUNTIME_ENV]);

  const modelIds = (present(env["AGENT_GATEWAY_MODELS"]) ?? "assistant")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (modelIds.length === 0) throw new Error("AGENT_GATEWAY_MODELS must name at least one logical model.");

  const principalId = present(env["AGENT_GATEWAY_PRINCIPAL_ID"]) ?? "local";
  const credential = required(env, "AGENT_GATEWAY_TOKEN");

  const config: GatewayConfig = {
    version: VERSION,
    principals: [{ id: principalId, credential, models: modelIds }],
    models: modelIds.map((id) => ({ id })),
    runtime: createFakeRuntime(),
  };

  if (runtime === "fake") return { config, runtime };

  const providerOptions = piProviderOptionsFromEnv(env);
  // A misconfiguration would hand the upstream credential to every client.
  if (credential === providerOptions.apiKey) {
    throw new Error("AGENT_GATEWAY_TOKEN must differ from PI_API_KEY.");
  }

  return {
    runtime,
    config: { ...config, runtime: createPiProviderRuntime(providerOptions).runtime },
  };
}

/**
 * One operational line for stdout: runtime kind, bound URL and logical models.
 * No upstream URL, session path, prompt or credential.
 */
export function startupMessage(input: { url: string; runtime: RuntimeKind; models: string[] }): string {
  return `agent-gateway ${VERSION} listening on ${input.url} (${input.runtime} runtime, models: ${input.models.join(", ")})\n`;
}
