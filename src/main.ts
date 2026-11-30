/**
 * Local development entrypoint.
 *
 * The default is the deterministic fake runtime, which can only prove the
 * protocol. A real model is composed only on explicit request:
 *
 *   AGENT_GATEWAY_RUNTIME=pi PI_MODEL_ID=… PI_BASE_URL=… PI_API_KEY=… \
 *   PI_STORE_DIR=… PI_SYSTEM_PROMPT=… AGENT_GATEWAY_TOKEN=… npm start
 *
 * Every value comes from the environment the operator set; nothing is read from
 * files, arguments or a provider catalog, and no value is ever printed. Startup
 * failures report the variable name, never its content.
 */
import { composeGateway, startupMessage } from "./composition.ts";
import { createGateway } from "./server.ts";

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? fallback : value;
}

try {
  const { config, runtime } = composeGateway();
  const gateway = createGateway(config);
  const { url } = await gateway.listen({
    host: optional("AGENT_GATEWAY_HOST", "127.0.0.1"),
    port: Number(optional("AGENT_GATEWAY_PORT", "8787")),
  });

  process.stdout.write(
    startupMessage({
      url,
      runtime,
      models: config.models.map((model) => model.id),
    }),
  );

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void gateway.close().then(() => process.exit(0));
    });
  }
} catch (error) {
  // One line, no stack and no values: a failed start must not echo a credential.
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
