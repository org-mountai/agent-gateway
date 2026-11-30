/**
 * A server tool name is reserved. A client that offers the same name must get a
 * request error — never a 500 from inside the runtime, and never a model call
 * that could not be routed to exactly one owner.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, postCompletion } from "./helpers.ts";
import { createPiRuntime } from "../src/runtimes/pi.ts";
import { createFauxUpstream, fauxAssistantMessage, fauxToolCall, tempStore } from "./pi-upstream.ts";

function serverTool(name: string) {
  return {
    name,
    description: "Server-owned stored data.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => "{}",
  };
}

test("a client tool named like a server tool is refused before the runtime runs", async (t) => {
  const upstream = createFauxUpstream([() => fauxAssistantMessage("should not happen")]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
      serverTools: [serverTool("vault_read")],
    }),
    serverToolNames: ["vault_read"],
  });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    tools: [
      { type: "function", function: { name: "device_time", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "vault_read", parameters: { type: "object", properties: {} } } },
    ],
    messages: [{ role: "user", content: "Lies etwas." }],
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.error.type, "invalid_request_error");
  assert.equal(result.body.error.code, "tool_name_conflict");
  assert.equal(result.body.error.param, "tools[1].function.name");
  assert.match(result.body.error.message, /vault_read/);
  assert.equal(result.body.error.message.includes("/"), false, "the refusal carries no path");
  assert.equal(upstream.callCount, 0, "the model is never asked about an ambiguous tool");
});

test("a client tool name that merely contains a server tool name is allowed", async (t) => {
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("vault_read_only", {}, { id: "call_own" }), { stopReason: "toolUse" }),
  ]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
      serverTools: [serverTool("vault_read")],
    }),
    serverToolNames: ["vault_read"],
  });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    tools: [{ type: "function", function: { name: "vault_read_only", parameters: { type: "object", properties: {} } } }],
    messages: [{ role: "user", content: "Nutz dein eigenes Werkzeug." }],
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.choices[0].finish_reason, "tool_calls");
  assert.equal(result.body.choices[0].message.tool_calls[0].function.name, "vault_read_only");
});

test("the same request passes when the deployment reserves no server tool names", async (t) => {
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("vault_read", {}, { id: "call_client" }), { stopReason: "toolUse" }),
  ]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    tools: [{ type: "function", function: { name: "vault_read", parameters: { type: "object", properties: {} } } }],
    messages: [{ role: "user", content: "Lies etwas." }],
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.choices[0].message.tool_calls[0].function.name, "vault_read");
});
