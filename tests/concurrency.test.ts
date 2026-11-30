import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { startGateway, bearer, postCompletion, ALPHA, BETA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

const PROMPT = "Ein Text, der über mehrere Deltas läuft und das Turn offen hält.";

async function startStreamingTurn(
  url: string,
  conversationId: string,
  credential: string,
): Promise<Response> {
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      ...bearer(credential),
      "content-type": "application/json",
      "x-agent-conversation-id": conversationId,
    },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: PROMPT }],
    }),
  });
  assert.equal(response.status, 200);
  return response;
}

test("a second turn in the same conversation is rejected while the first is running", async (t) => {
  const runtime = createFakeRuntime({ chunkDelayMs: 25 });
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-busy" };
  const inFlight = await startStreamingTurn(server.url, "conv-busy", ALPHA.credential);

  const concurrent = await postCompletion(
    server.url,
    {
      model: "assistant",
      messages: [
        { role: "user", content: PROMPT },
        { role: "user", content: "zweiter Prompt in derselben Conversation" },
      ],
    },
    conversation,
  );

  assert.equal(concurrent.status, 409);
  assert.equal(concurrent.body.error.code, "conversation_busy");
  assert.equal(concurrent.body.error.type, "conflict_error");
  // The rejected turn never reached the runtime.
  assert.equal(runtime.observations.runs.length, 1);

  await inFlight.text();

  // Once the first turn is over, the same conversation accepts the next one.
  let accepted = 0;
  for (let attempt = 0; attempt < 100 && accepted !== 200; attempt += 1) {
    const next = await postCompletion(
      server.url,
      { model: "assistant", messages: [{ role: "user", content: "danach" }] },
      conversation,
    );
    accepted = next.status;
    if (accepted !== 200) await sleep(10);
  }
  assert.equal(accepted, 200, "the lease must be released when a turn ends");
  assert.equal(runtime.observations.started.length, 1);
});

test("a busy conversation does not block a different principal", async (t) => {
  const runtime = createFakeRuntime({ chunkDelayMs: 25 });
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  // Same client conversation id on purpose: the conversation key includes the
  // principal, so these are two independent conversations.
  const inFlight = await startStreamingTurn(server.url, "shared-chat", ALPHA.credential);

  const otherPrincipal = await postCompletion(
    server.url,
    { model: "assistant", messages: [{ role: "user", content: "unabhängig" }] },
    { "x-agent-conversation-id": "shared-chat" },
    BETA.credential,
  );

  assert.equal(otherPrincipal.status, 200);
  const otherModel = await postCompletion(
    server.url,
    { model: "reviewer", messages: [{ role: "user", content: "unabhängig" }] },
    { "x-agent-conversation-id": "shared-chat" },
    BETA.credential,
  );
  assert.equal(otherModel.status, 200);

  await inFlight.text();
  assert.equal(runtime.observations.started.length, 3);
});
