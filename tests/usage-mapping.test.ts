/**
 * Wire usage is OpenAI-compatible and additive, while Pi reports split counters.
 * These are pure mappings: no runtime, no provider, no network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { emptyUsageParts, toGatewayUsage } from "../src/runtimes/pi.ts";

test("cached prompt tokens are part of prompt_tokens, not a subtraction", () => {
  // A real DeepSeek turn: 249 uncached + 128 cache reads + 13 completion tokens.
  // Pi reported totalTokens 390 for the same message.
  assert.deepEqual(toGatewayUsage({ input: 121, output: 13, cacheRead: 128, cacheWrite: 0 }), {
    prompt_tokens: 249,
    completion_tokens: 13,
    total_tokens: 262,
  });
});

test("cache writes are prompt tokens too, because Pi already removed them from input", () => {
  assert.deepEqual(toGatewayUsage({ input: 100, output: 5, cacheRead: 0, cacheWrite: 50 }), {
    prompt_tokens: 150,
    completion_tokens: 5,
    total_tokens: 155,
  });
});

test("a turn without cache reporting is unchanged", () => {
  assert.deepEqual(toGatewayUsage({ input: 60, output: 1, cacheRead: 0, cacheWrite: 0 }), {
    prompt_tokens: 60,
    completion_tokens: 1,
    total_tokens: 61,
  });
});

test("parts accumulate across every provider request in one turn", () => {
  const parts = emptyUsageParts();
  for (const message of [
    { input: 300, output: 20, cacheRead: 0, cacheWrite: 0 },
    { input: 121, output: 13, cacheRead: 128, cacheWrite: 0 },
  ]) {
    parts.input += message.input;
    parts.output += message.output;
    parts.cacheRead += message.cacheRead;
    parts.cacheWrite += message.cacheWrite;
  }

  assert.deepEqual(toGatewayUsage(parts), {
    prompt_tokens: 549,
    completion_tokens: 33,
    total_tokens: 582,
  });
});

test("the wire total always equals prompt plus completion", () => {
  for (const parts of [
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
    { input: 999, output: 7, cacheRead: 12, cacheWrite: 0 },
  ]) {
    const usage = toGatewayUsage(parts);
    assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens);
  }
});
