/**
 * The development composition root: selection is explicit, the default cannot
 * reach a model, and nothing is discovered. No test performs a network request.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { RUNTIME_ENV, RUNTIMES, composeGateway, parseRuntimeKind, startupMessage } from "../src/composition.ts";
import { PI_PROVIDER_ENV } from "../src/runtimes/pi-provider.ts";
import { tempStore } from "./pi-upstream.ts";

const TOKEN = "gateway-token-for-tests";
const UPSTREAM_KEY = "upstream-key-for-tests";

function piEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    [RUNTIME_ENV]: "pi",
    AGENT_GATEWAY_TOKEN: TOKEN,
    [PI_PROVIDER_ENV.modelId]: "test-upstream",
    [PI_PROVIDER_ENV.baseUrl]: "https://upstream.invalid/v1",
    [PI_PROVIDER_ENV.apiKey]: UPSTREAM_KEY,
    [PI_PROVIDER_ENV.storeDir]: tempStore(),
    [PI_PROVIDER_ENV.systemPrompt]: "Answer briefly.",
    ...overrides,
  };
}

test("an unconfigured start composes the fake runtime and needs no provider values", () => {
  const { config, runtime } = composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN });

  assert.equal(runtime, "fake");
  assert.equal(config.version, "0.1.0");
  assert.deepEqual(
    config.models.map((model) => model.id),
    ["assistant"],
  );
  assert.equal(config.principals[0]?.id, "local");
  assert.equal(config.principals[0]?.credential, TOKEN);
  assert.deepEqual(config.principals[0]?.models, ["assistant"]);
});

test("the runtime is selected by name and defaults to fake", () => {
  assert.equal(parseRuntimeKind(undefined), "fake");
  assert.equal(parseRuntimeKind("  "), "fake");
  for (const kind of RUNTIMES) assert.equal(parseRuntimeKind(kind), kind);

  // A larger or different value is a startup error, never a silent downgrade.
  for (const value of ["real", "PI", "pi, fake", "openai"]) {
    assert.throws(
      () => parseRuntimeKind(value),
      (error: unknown) => error instanceof Error && error.message.includes(RUNTIME_ENV),
      `${value} must be rejected`,
    );
  }
});

test("explicit pi composition builds a runtime without contacting the upstream", () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("composition must not fetch");
  }) as typeof fetch;

  let composed;
  try {
    composed = composeGateway(piEnv({ AGENT_GATEWAY_MODELS: " assistant , reviewer " }));
  } finally {
    globalThis.fetch = original;
  }

  assert.equal(calls, 0);
  assert.equal(composed.runtime, "pi");
  assert.deepEqual(
    composed.config.models.map((model) => model.id),
    ["assistant", "reviewer"],
  );
  assert.equal(typeof composed.config.runtime.startConversation, "function");
  assert.equal(typeof composed.config.runtime.resumeConversation, "function");
});

test("pi without provider environment fails by variable name, never by value", () => {
  for (const key of ["modelId", "baseUrl", "apiKey", "storeDir", "systemPrompt"] as const) {
    const env = piEnv({ [PI_PROVIDER_ENV[key]]: undefined });
    assert.throws(
      () => composeGateway(env),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(PI_PROVIDER_ENV[key]) &&
        !error.message.includes(TOKEN) &&
        !error.message.includes(UPSTREAM_KEY),
      `missing ${PI_PROVIDER_ENV[key]} must be reported`,
    );
  }
});

test("a missing gateway credential fails before any runtime is composed", () => {
  const cases: Record<string, string | undefined>[] = [{}, { ...piEnv() }];
  for (const env of cases) {
    const withoutToken = { ...env };
    delete withoutToken.AGENT_GATEWAY_TOKEN;
    assert.throws(
      () => composeGateway(withoutToken),
      (error: unknown) =>
        error instanceof Error && error.message.includes("AGENT_GATEWAY_TOKEN") && !error.message.includes(UPSTREAM_KEY),
    );
  }
});

test("the upstream credential is refused as a client credential", () => {
  assert.throws(
    () => composeGateway(piEnv({ AGENT_GATEWAY_TOKEN: UPSTREAM_KEY })),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("AGENT_GATEWAY_TOKEN") &&
      error.message.includes("PI_API_KEY") &&
      !error.message.includes(UPSTREAM_KEY),
  );
});

test("a model list with no usable id is rejected", () => {
  assert.throws(
    () => composeGateway({ AGENT_GATEWAY_TOKEN: TOKEN, AGENT_GATEWAY_MODELS: " , , " }),
    (error: unknown) => error instanceof Error && error.message.includes("AGENT_GATEWAY_MODELS"),
  );
});

test("the startup line carries runtime, url and logical models only", () => {
  const line = startupMessage({ url: "http://127.0.0.1:8787", runtime: "pi", models: ["assistant"] });

  assert.match(line, /pi runtime/);
  assert.match(line, /http:\/\/127\.0\.0\.1:8787/);
  for (const secret of [TOKEN, UPSTREAM_KEY, "https://upstream.invalid/v1", "Answer briefly."]) {
    assert.equal(line.includes(secret), false);
  }
});

test("a failed start exits with the variable name only, without a stack", () => {
  const script = fileURLToPath(new URL("../src/main.ts", import.meta.url));

  const unknownRuntime = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    timeout: 20_000,
    env: { AGENT_GATEWAY_RUNTIME: "openai", AGENT_GATEWAY_TOKEN: "token-that-must-not-be-printed" },
  });
  assert.equal(unknownRuntime.status, 1);
  assert.match(unknownRuntime.stderr, /AGENT_GATEWAY_RUNTIME/);
  assert.equal(unknownRuntime.stderr.includes("token-that-must-not-be-printed"), false);
  assert.equal(unknownRuntime.stderr.includes("    at "), false, "no stack trace on a configuration error");

  const incompleteProvider = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    timeout: 20_000,
    env: { AGENT_GATEWAY_RUNTIME: "pi", AGENT_GATEWAY_TOKEN: "token-that-must-not-be-printed" },
  });
  assert.equal(incompleteProvider.status, 1);
  assert.match(incompleteProvider.stderr, /Missing Pi provider configuration/);
  assert.match(incompleteProvider.stderr, /PI_MODEL_ID/);
  assert.equal(incompleteProvider.stderr.includes("token-that-must-not-be-printed"), false);
});
