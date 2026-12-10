/**
 * Development composition root for `npm start`.
 *
 * The default is still the deterministic fake runtime. A real Pi runtime is only
 * composed when the deployment asks for it explicitly: `AGENT_GATEWAY_RUNTIME=pi`
 * for the explicit adapter over one OpenAI-chat endpoint, `pi-native` for a
 * native Pi session with the deployment's own discovery, settings and tools.
 * There is no ambient default, and no error message ever contains a value.
 *
 * This is a local development entrypoint, not a production deployment recipe.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { GatewayConfig } from "./config.ts";
import type { GatewayLimits } from "./limits.ts";
import type { ServerTool } from "./runtime.ts";
import { createFakeRuntime } from "./runtimes/fake.ts";
import { createPiNativeRuntime } from "./runtimes/pi-native.ts";
import { createPiProviderRuntime, piProviderOptionsFromEnv } from "./runtimes/pi-provider.ts";
import { createVaultTools } from "./adapters/vault.ts";

/** Non-sensitive build identifier reported by `GET /healthz`. */
export const VERSION = "0.1.0";

/** Selects which runtime this process composes. Anything else is a startup error. */
export const RUNTIME_ENV = "AGENT_GATEWAY_RUNTIME";
export const RUNTIMES = ["fake", "pi", "pi-native"] as const;
export type RuntimeKind = (typeof RUNTIMES)[number];

/**
 * Deployment overrides for the hard caps.
 *
 * Only the turn budget is exposed here: it is the one limit an Agent Box must
 * be able to shorten for a bounded enforcement test. The other caps keep their
 * safe defaults and are not silently loosened by an environment typo.
 */
export const LIMITS_ENV = {
  requestTimeoutMs: "AGENT_GATEWAY_REQUEST_TIMEOUT_MS",
} as const;

/**
 * The optional read-only knowledge root.
 *
 * Every variable belongs to the deployment, not to this repository: a path the
 * operator owns, an allowlist inside it, an optional deny list inside that
 * allowlist, and a bound for what stored data may enter one turn. No value here
 * has a default location, and the deny list carries no name of its own: what a
 * deployment excludes is its business, not this module's.
 */
export const VAULT_ENV = {
  root: "AGENT_GATEWAY_VAULT_ROOT",
  allow: "AGENT_GATEWAY_VAULT_ALLOW",
  deny: "AGENT_GATEWAY_VAULT_DENY",
  serverToolBudgetBytes: "AGENT_GATEWAY_SERVER_TOOL_BUDGET_BYTES",
} as const;

/** Default turn budget for server tool results when stored-data tools are composed. */
export const DEFAULT_SERVER_TOOL_BUDGET_BYTES = 64 * 1024;

/**
 * The native Pi mode's three paths, and the optional node context.
 *
 * There is no default anywhere: a native session runs in a directory, with a Pi
 * configuration and a store the operator names, because all three decide what the
 * agent can read and where its conversations live. Model, provider, thinking
 * level and credentials stay in that agent directory — the deployment's normal Pi
 * configuration — so this mode reads no model value and prints none.
 */
export const PI_NATIVE_ENV = {
  cwd: "PI_NATIVE_CWD",
  agentDir: "PI_NATIVE_AGENT_DIR",
  storeDir: "PI_STORE_DIR",
  appendixFile: "PI_NATIVE_APPENDIX_FILE",
} as const;

/**
 * Pi's own agent-directory variable.
 *
 * Pi's built-in MCP extension resolves `mcp.json` from `getAgentDir()`, which
 * reads this variable and falls back to `~/.pi/agent`. Since a native runtime
 * names its agent directory explicitly, the two must agree — otherwise the
 * session would use one configuration and MCP another. Composition points the
 * process at `PI_NATIVE_AGENT_DIR` when the variable is unset and refuses a
 * conflicting value.
 */
export const PI_AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** Upper bound for the node appendix file. A context note larger than this is a mistake. */
export const MAX_APPENDIX_BYTES = 64 * 1024;

export interface Composition {
  config: GatewayConfig;
  /** Which runtime was composed; reported on stdout as its only startup fact. */
  runtime: RuntimeKind;
}

/**
 * What an embedding deployment adds on top of the environment.
 *
 * Server tools are the only accepted addition: they belong in code (a task-store
 * client, a clock) and cannot be expressed as an environment value. Their names
 * are merged with the adapter's own tools and reserved on the config, so a client
 * can never take one of them.
 */
export interface CompositionOptions {
  /** Tools this deployment owns, composed before the adapter's own tools. */
  serverTools?: ServerTool[];
}

function present(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

/** A required path from the environment; the message names the variable, never a value. */
function requiredPath(env: Record<string, string | undefined>, name: string): string {
  const value = present(env[name]);
  if (value === undefined) {
    throw new Error(`${name} must be set to a path the deployment owns.`);
  }
  return value;
}

/**
 * Reads the optional server-side node context for the native mode.
 *
 * It is appended below Pi's discovered prompt as one more section, so it explains
 * a client to the same agent without ever replacing the agent's own instructions.
 * The file is read once at startup and never hot-reloaded.
 */
function nativeAppendix(env: Record<string, string | undefined>): { appendSystemPrompt?: string[] } {
  const path = present(env[PI_NATIVE_ENV.appendixFile]);
  if (path === undefined) return {};
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch {
    throw new Error(`${PI_NATIVE_ENV.appendixFile} points to a file that cannot be read.`);
  }
  if (raw.byteLength > MAX_APPENDIX_BYTES) {
    throw new Error(`${PI_NATIVE_ENV.appendixFile} must not exceed ${MAX_APPENDIX_BYTES} bytes.`);
  }
  const text = raw.toString("utf8").trim();
  if (text.length === 0) {
    throw new Error(`${PI_NATIVE_ENV.appendixFile} is empty; unset it or write the node context.`);
  }
  return { appendSystemPrompt: [text] };
}

/**
 * Points Pi at the same agent directory the native runtime uses.
 *
 * Unset is the normal case: the process takes `PI_NATIVE_AGENT_DIR`. A value that
 * names a different directory is a startup error, because Pi's MCP extension
 * would then read servers from a configuration the session does not use. The
 * value never appears in the error.
 */
function alignAgentDirectory(env: Record<string, string | undefined>, agentDir: string): void {
  // The environment object is authoritative: in a real start it *is*
  // `process.env`, so an operator value is seen either way. A value this function
  // wrote itself is not an operator decision and can be re-pointed.
  const configured = present(env[PI_AGENT_DIR_ENV]);
  if (configured === undefined) {
    process.env[PI_AGENT_DIR_ENV] = resolve(agentDir);
    return;
  }
  // A `~` path is what Pi expands; comparing the unresolved string would refuse
  // a value that names the same directory.
  const expanded =
    configured === "~" ? homedir() : configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  if (resolve(expanded) !== resolve(agentDir)) {
    throw new Error(`${PI_NATIVE_ENV.agentDir} and ${PI_AGENT_DIR_ENV} must name the same directory.`);
  }
}

/** A required value that is not a credential: environment only, never a file or argument. */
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

interface VaultConfiguration {
  root: string;
  allow: string[];
  /** Absent and empty are the same thing here: no exclusion. */
  deny?: string[];
  serverToolBudgetBytes: number;
}

/** A comma-separated path list, trimmed; empty entries are dropped. */
function splitPathList(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Reads the optional vault configuration.
 *
 * Absent is the normal case and changes nothing. Present means complete: a root
 * without an allowlist, an allowlist without a root and an empty allowlist are
 * all startup errors, because "no allowlist" must never be read as "everything".
 */
function vaultConfiguration(env: Record<string, string | undefined>): VaultConfiguration | undefined {
  const root = present(env[VAULT_ENV.root]);
  const allowRaw = present(env[VAULT_ENV.allow]);
  const denyRaw = present(env[VAULT_ENV.deny]);
  const budgetRaw = present(env[VAULT_ENV.serverToolBudgetBytes]);

  if (root === undefined) {
    if (allowRaw !== undefined) throw new Error(`${VAULT_ENV.allow} requires ${VAULT_ENV.root}.`);
    if (denyRaw !== undefined) throw new Error(`${VAULT_ENV.deny} requires ${VAULT_ENV.root}.`);
    if (budgetRaw !== undefined) throw new Error(`${VAULT_ENV.serverToolBudgetBytes} requires ${VAULT_ENV.root}.`);
    return undefined;
  }

  if (allowRaw === undefined) {
    throw new Error(`${VAULT_ENV.root} requires a non-empty ${VAULT_ENV.allow}.`);
  }
  const allow = splitPathList(allowRaw);
  if (allow.length === 0) {
    throw new Error(`${VAULT_ENV.allow} must name at least one path inside the vault root.`);
  }

  // A deny list that is present but names nothing is refused: it reads like an
  // exclusion and excludes nothing, which is the one misunderstanding this
  // variable must not allow. Unset (or empty, the usual .env idiom) means "none".
  let deny: string[] | undefined;
  if (denyRaw !== undefined) {
    const parsed = splitPathList(denyRaw);
    if (parsed.length === 0) {
      throw new Error(`${VAULT_ENV.deny} must name at least one path inside the vault root, or be unset.`);
    }
    deny = parsed;
  }

  let serverToolBudgetBytes = DEFAULT_SERVER_TOOL_BUDGET_BYTES;
  if (budgetRaw !== undefined) {
    const parsed = Number(budgetRaw);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`${VAULT_ENV.serverToolBudgetBytes} must be a positive integer.`);
    }
    serverToolBudgetBytes = parsed;
  }

  return { root, allow, ...(deny === undefined ? {} : { deny }), serverToolBudgetBytes };
}

/**
 * Reads the optional turn-budget override.
 *
 * A malformed value is a startup error that names the variable only; a value is
 * never echoed, because the same message format is used for credentials.
 */
function gatewayLimitsFromEnv(
  env: Record<string, string | undefined>,
): Partial<GatewayLimits> | undefined {
  const raw = present(env[LIMITS_ENV.requestTimeoutMs]);
  if (raw === undefined) return undefined;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(`${LIMITS_ENV.requestTimeoutMs} must be a positive integer number of milliseconds.`);
  }
  const requestTimeoutMs = Number(raw);
  if (!Number.isSafeInteger(requestTimeoutMs)) {
    throw new Error(`${LIMITS_ENV.requestTimeoutMs} must be a positive integer number of milliseconds.`);
  }
  return { requestTimeoutMs };
}

/**
 * Builds the gateway configuration from an environment object the caller owns.
 *
 * `pi` requires exactly the variables `piProviderOptionsFromEnv` reads; nothing
 * is defaulted to an ambient credential and the upstream key never becomes a
 * client credential. Without vault variables the composed runtime is identical to
 * the phase-4 one.
 */
export function composeGateway(
  env: Record<string, string | undefined> = process.env,
  options: CompositionOptions = {},
): Composition {
  const runtime = parseRuntimeKind(env[RUNTIME_ENV]);
  const vault = vaultConfiguration(env);
  const embeddingTools = [...(options.serverTools ?? [])];

  if (vault !== undefined && runtime !== "pi") {
    throw new Error(
      `${VAULT_ENV.root} requires ${RUNTIME_ENV}=pi; a native Pi session reads its own workspace and composes no vault tools.`,
    );
  }
  if (embeddingTools.length > 0 && runtime !== "pi") {
    throw new Error(
      `Deployment server tools require ${RUNTIME_ENV}=pi; a native Pi session brings its own tools instead.`,
    );
  }
  assertDistinctServerToolNames(embeddingTools);

  const modelIds = (present(env["AGENT_GATEWAY_MODELS"]) ?? "assistant")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (modelIds.length === 0) throw new Error("AGENT_GATEWAY_MODELS must name at least one logical model.");

  const principalId = present(env["AGENT_GATEWAY_PRINCIPAL_ID"]) ?? "local";
  const credential = required(env, "AGENT_GATEWAY_TOKEN");
  const limitOverrides = gatewayLimitsFromEnv(env);

  const config: GatewayConfig = {
    version: VERSION,
    principals: [{ id: principalId, credential, models: modelIds }],
    models: modelIds.map((id) => ({ id })),
    runtime: createFakeRuntime(),
    ...(limitOverrides === undefined ? {} : { limits: limitOverrides }),
  };

  if (runtime === "fake") return { config, runtime };
  if (runtime === "pi-native") {
    const cwd = requiredPath(env, PI_NATIVE_ENV.cwd);
    const agentDir = requiredPath(env, PI_NATIVE_ENV.agentDir);
    const storeDir = requiredPath(env, PI_NATIVE_ENV.storeDir);
    const appendix = nativeAppendix(env);
    alignAgentDirectory(env, agentDir);
    const native = createPiNativeRuntime({ cwd, agentDir, storeDir, ...appendix });
    return { runtime, config: { ...config, runtime: native } };
  }

  const providerOptions = piProviderOptionsFromEnv(env);
  // A misconfiguration would hand the upstream credential to every client.
  if (credential === providerOptions.apiKey) {
    throw new Error("AGENT_GATEWAY_TOKEN must differ from PI_API_KEY.");
  }

  const serverTools: ServerTool[] = [
    ...embeddingTools,
    ...(providerOptions.serverTools ?? []),
    ...(vault === undefined ? [] : createVaultTools({ root: vault.root, allow: vault.allow, deny: vault.deny })),
  ];
  // One owner per tool name, decided here rather than by a runtime that would
  // fail later with a shape-only message. Never renamed automatically.
  assertDistinctServerToolNames(serverTools);

  const composed = createPiProviderRuntime({
    ...providerOptions,
    ...(serverTools.length === 0 ? {} : { serverTools }),
    ...(vault === undefined ? {} : { serverToolBudgetBytes: vault.serverToolBudgetBytes }),
  });

  const serverToolNames = serverTools.map((tool) => tool.name);

  return {
    runtime,
    config: {
      ...config,
      runtime: composed.runtime,
      ...(serverToolNames.length === 0 ? {} : { serverToolNames }),
    },
  };
}

/**
 * Refuses two server tools with one name.
 *
 * The runtime adapter rejects duplicates as well, but by then the names are just
 * a map key and the message cannot say that this is a deployment conflict. Names
 * are never disambiguated automatically: the model would then call a tool under a
 * name the deployment never chose.
 */
function assertDistinctServerToolNames(tools: readonly ServerTool[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (seen.has(tool.name)) {
      throw new Error(`Server tool name "${tool.name}" is configured twice; tool names must be unique.`);
    }
    seen.add(tool.name);
  }
}

/**
 * One operational line for stdout: runtime kind, bound URL and logical models.
 * No upstream URL, session path, prompt or credential.
 */
export function startupMessage(input: { url: string; runtime: RuntimeKind; models: string[] }): string {
  return `agent-gateway ${VERSION} listening on ${input.url} (${input.runtime} runtime, models: ${input.models.join(", ")})\n`;
}
