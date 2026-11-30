import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, bearer, postCompletion, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

/**
 * Open Minis previously rendered reasoning twice when a proxy emitted the same
 * string under both `reasoning_content` and `reasoning`. One representation only.
 */
test("streamed reasoning uses exactly one alias", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: "think:Hello gateway" }],
    }),
  });
  const raw = await response.text();

  assert.equal(raw.includes('"reasoning_content"'), true);
  assert.equal(raw.includes('"reasoning"'), false, '"reasoning" must not duplicate the same text');
  assert.equal(raw.includes('"reasoning_details"'), false, '"reasoning_details" must not appear');

  const reasoning = raw
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((frame) => frame !== "" && frame !== "[DONE]")
    .map((frame) => JSON.parse(frame) as { choices?: { delta: { reasoning_content?: string } }[] })
    .map((chunk) => chunk.choices?.[0]?.delta.reasoning_content ?? "")
    .join("");
  assert.equal(reasoning, "Denke nach.");
});

test("non-streaming reasoning is attached once to the assistant message", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: "think:Hello gateway" }],
  });

  assert.equal(result.status, 200);
  const message = result.body.choices[0].message as Record<string, unknown>;
  assert.equal(message["reasoning_content"], "Denke nach.");
  assert.equal(message["content"], "Hello gateway");
  assert.equal("reasoning" in message, false);
  assert.equal("reasoning_details" in message, false);
});
