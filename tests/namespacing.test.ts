import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, postCompletion, ALPHA, BETA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";
import { createGateway } from "../src/server.ts";
import { testConfig } from "./helpers.ts";

const TOOLS = [{ type: "function", function: { name: "device_time", parameters: { type: "object" } } }];

test("two principals reusing one client conversation id get independent conversations", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "shared-chat" };
  const userTurn = { role: "user", content: "tool:device_time {}" };

  const alpha = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [userTurn] },
    conversation,
    ALPHA.credential,
  );
  const beta = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [userTurn] },
    conversation,
    BETA.credential,
  );

  assert.equal(alpha.status, 200);
  assert.equal(beta.status, 200);
  assert.equal(runtime.observations.started.length, 2);
  assert.equal(new Set(runtime.observations.started).size, 2, "the runtime must see distinct conversations");

  // Beta cannot answer a tool call that alpha's conversation is waiting for.
  const alphaCall = alpha.body.choices[0].message.tool_calls[0];
  const crossPrincipal = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        userTurn,
        { role: "assistant", content: null, tool_calls: [alphaCall] },
        { role: "tool", tool_call_id: alphaCall.id, content: "{}" },
      ],
    },
    conversation,
    BETA.credential,
  );
  assert.equal(crossPrincipal.status, 409);
  assert.equal(crossPrincipal.body.error.code, "tool_result_mismatch");
});

test("one client conversation id used with two logical models stays two conversations", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "shared-chat" };
  const messages = [{ role: "user", content: "hello" }];

  const assistant = await postCompletion(
    server.url,
    { model: "assistant", messages },
    conversation,
    BETA.credential,
  );
  const reviewer = await postCompletion(
    server.url,
    { model: "reviewer", messages },
    conversation,
    BETA.credential,
  );

  assert.equal(assistant.status, 200);
  assert.equal(reviewer.status, 200);
  assert.equal(runtime.observations.started.length, 2);
  assert.equal(new Set(runtime.observations.started).size, 2);
});

test("configuration ids that would make conversation keys ambiguous are rejected", () => {
  // The namespace separator is ":", so a principal or model id containing one
  // could collide with another principal's conversation.
  assert.throws(
    () => createGateway(testConfig({ principals: [{ ...ALPHA, id: "alpha:beta" }] })),
    /principal/i,
  );
  assert.throws(
    () => createGateway(testConfig({ models: [{ id: "assistant:v2" }] })),
    /model/i,
  );
});
