/**
 * The provider composition root: explicit values only, no discovery, no network.
 * A smoke test proves construction and failure modes, not a provider handshake.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  PI_PROVIDER_ENV,
  createPiProviderRuntime,
  openAiCompatibleModel,
  piProviderOptionsFromEnv,
  type PiProviderOptions,
} from "../src/runtimes/pi-provider.ts";
import { tempStore } from "./pi-upstream.ts";

const SECRET = "sk-test-not-a-real-credential";

function options(overrides: Partial<PiProviderOptions> = {}): PiProviderOptions {
  return {
    modelId: "test-model",
    baseUrl: "https://upstream.invalid/v1",
    apiKey: SECRET,
    storeDir: tempStore(),
    systemPrompt: "You are the gateway.",
    ...overrides,
  };
}

test("an explicit configuration builds a runtime and an OpenAI-chat model", () => {
  const { runtime, model } = createPiProviderRuntime(options());

  assert.equal(model.api, "openai-completions");
  assert.equal(model.id, "test-model");
  assert.equal(model.name, "test-model");
  assert.equal(model.provider, "gateway");
  assert.equal(model.baseUrl, "https://upstream.invalid/v1");
  assert.equal(model.contextWindow, 128_000);
  assert.equal(model.maxTokens, 4_096);
  assert.equal(typeof runtime.startConversation, "function");
  assert.equal(typeof runtime.resumeConversation, "function");
});

test("the credential never enters the model descriptor", () => {
  const { model } = createPiProviderRuntime(options());
  assert.equal(JSON.stringify(model).includes(SECRET), false);
});

test("construction performs no network request", () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls += 1;
    throw new Error("construction must not fetch");
  }) as typeof fetch;
  try {
    createPiProviderRuntime(options());
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(calls, 0);
});

test("missing and invalid options fail with the option name, never the value", () => {
  for (const key of ["modelId", "baseUrl", "apiKey", "storeDir", "systemPrompt"] as const) {
    const broken = { ...options(), [key]: "" };
    assert.throws(
      () => createPiProviderRuntime(broken),
      (error: unknown) => error instanceof Error && error.message.includes(`"${key}"`) && !error.message.includes(SECRET),
      `missing ${key} must be reported`,
    );
  }

  for (const key of ["contextWindow", "maxTokens"] as const) {
    const broken = { ...options(), [key]: 0 };
    assert.throws(
      () => openAiCompatibleModel(broken),
      (error: unknown) => error instanceof Error && error.message.includes(`"${key}"`),
    );
  }
});

test("environment composition reads only the passed object and names missing values", () => {
  assert.throws(
    () => piProviderOptionsFromEnv({}),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(PI_PROVIDER_ENV.modelId) &&
      error.message.includes(PI_PROVIDER_ENV.apiKey),
  );

  const composed = piProviderOptionsFromEnv({
    [PI_PROVIDER_ENV.modelId]: "test-model",
    [PI_PROVIDER_ENV.baseUrl]: "https://upstream.invalid/v1",
    [PI_PROVIDER_ENV.apiKey]: SECRET,
    [PI_PROVIDER_ENV.storeDir]: tempStore(),
    [PI_PROVIDER_ENV.systemPrompt]: "You are the gateway.",
    [PI_PROVIDER_ENV.contextWindow]: "32000",
    [PI_PROVIDER_ENV.maxSteps]: "4",
    [PI_PROVIDER_ENV.maxTokens]: "",
  });

  assert.equal(composed.modelId, "test-model");
  assert.equal(composed.contextWindow, 32_000);
  assert.equal(composed.maxSteps, 4);
  assert.equal(composed.maxTokens, undefined);

  assert.throws(
    () =>
      piProviderOptionsFromEnv({
        [PI_PROVIDER_ENV.modelId]: "test-model",
        [PI_PROVIDER_ENV.baseUrl]: "https://upstream.invalid/v1",
        [PI_PROVIDER_ENV.apiKey]: SECRET,
        [PI_PROVIDER_ENV.storeDir]: tempStore(),
        [PI_PROVIDER_ENV.systemPrompt]: "You are the gateway.",
        [PI_PROVIDER_ENV.contextWindow]: "lots",
      }),
    (error: unknown) => error instanceof Error && error.message.includes(PI_PROVIDER_ENV.contextWindow),
  );

  // The composed runtime is fully explicit: no ambient credential is consulted.
  const { runtime } = createPiProviderRuntime(composed);
  assert.equal(typeof runtime.startConversation, "function");
});
