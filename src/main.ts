/**
 * Phase 1 entrypoint: the protocol harness.
 *
 * It deliberately serves the deterministic fake runtime. There is no model, no
 * provider key and no Pi adapter yet, so this process can only prove the
 * protocol, never answer a real question.
 */
import { createGateway } from "./server.ts";
import { createFakeRuntime } from "./runtimes/fake.ts";
import type { GatewayConfig } from "./config.ts";

const VERSION = "0.1.0";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set. Credentials are never read from files or arguments.`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? fallback : value;
}

const host = optional("AGENT_GATEWAY_HOST", "127.0.0.1");
const port = Number(optional("AGENT_GATEWAY_PORT", "8787"));
const principalId = optional("AGENT_GATEWAY_PRINCIPAL_ID", "local");
const modelIds = optional("AGENT_GATEWAY_MODELS", "assistant")
  .split(",")
  .map((id) => id.trim())
  .filter((id) => id.length > 0);

const config: GatewayConfig = {
  version: VERSION,
  principals: [{ id: principalId, credential: required("AGENT_GATEWAY_TOKEN"), models: modelIds }],
  models: modelIds.map((id) => ({ id })),
  runtime: createFakeRuntime(),
};

const gateway = createGateway(config);
const { url } = await gateway.listen({ host, port });

// Operational metadata only: no prompts, credentials or file system paths.
process.stdout.write(
  `agent-gateway ${VERSION} listening on ${url} (fake runtime, models: ${modelIds.join(", ")})\n`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void gateway.close().then(() => process.exit(0));
  });
}
