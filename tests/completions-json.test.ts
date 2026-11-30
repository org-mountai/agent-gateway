import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, bearer, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

test("POST /v1/chat/completions answers a text request as JSON", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      ...bearer(ALPHA.credential),
      "content-type": "application/json",
      "x-agent-request-id": "req-json-1",
    },
    body: JSON.stringify({
      model: "assistant",
      messages: [{ role: "user", content: "Hello gateway" }],
    }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  // Correlation id is echoed so a client can correlate diagnostics.
  assert.equal(response.headers.get("x-agent-request-id"), "req-json-1");
  // No conversation header was sent, so the gateway hands one back for continuity.
  const conversationId = response.headers.get("x-agent-conversation-id");
  assert.equal(typeof conversationId, "string");
  assert.equal((conversationId ?? "").length > 0, true);

  const body = (await response.json()) as {
    id: string;
    object: string;
    created: number;
    model: string;
    choices: {
      index: number;
      message: { role: string; content: string };
      finish_reason: string;
    }[];
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  };

  assert.match(body.id, /^chatcmpl_/);
  assert.equal(body.object, "chat.completion");
  assert.equal(Number.isInteger(body.created), true);
  assert.equal(body.model, "assistant");
  assert.equal(body.choices.length, 1);
  assert.deepEqual(body.choices[0]?.message, { role: "assistant", content: "Hello gateway" });
  assert.equal(body.choices[0]?.index, 0);
  assert.equal(body.choices[0]?.finish_reason, "stop");
  // "Hello gateway" is 13 characters; the fake bills one token per 4 characters.
  assert.deepEqual(body.usage, { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 });

  // The runtime saw the transcript and started exactly one conversation.
  assert.equal(runtime.observations.started.length, 1);
  assert.deepEqual(runtime.observations.runs[0]?.messages, [
    { role: "user", content: "Hello gateway" },
  ]);
});
