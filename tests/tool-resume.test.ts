import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, postCompletion } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

const TOOLS = [
  {
    type: "function",
    function: {
      name: "device_time",
      description: "Current local time on the device.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
];

interface CompletionBody {
  choices: {
    finish_reason: string;
    message: {
      role: string;
      content: string | null;
      tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[];
    };
  }[];
}

test("a client tool result resumes the same conversation and finishes the answer", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-tool-roundtrip" };
  const userTurn = { role: "user", content: 'tool:device_time {"timezone":"Europe/Berlin"}' };

  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [userTurn] },
    conversation,
  );
  assert.equal(first.status, 200);
  const call = first.body.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, "device_time");

  const second = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        userTurn,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "2026-11-30T10:15:00+01:00" },
      ],
    },
    conversation,
  );

  assert.equal(second.status, 200);
  const body = second.body as CompletionBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Tool result received: 2026-11-30T10:15:00+01:00");
  assert.equal(body.choices[0]?.message.tool_calls, undefined);

  // One conversation, resumed: the runtime was never asked to start a second one.
  assert.equal(runtime.observations.started.length, 1);
  assert.equal(runtime.observations.runs.length, 2);
  const resumed = runtime.observations.runs[1];
  assert.deepEqual(resumed?.messages.at(-1), {
    role: "tool",
    toolCallId: call.id,
    content: "2026-11-30T10:15:00+01:00",
  });
  // The client's result reached the runtime as data, not as a server execution.
  assert.equal(runtime.observations.serverToolExecutions.length, 0);
});

test("a tool result that answers no pending call is rejected", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-tool-mismatch" };
  const userTurn = { role: "user", content: 'tool:device_time {}' };

  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [userTurn] },
    conversation,
  );
  assert.equal(first.status, 200);

  const mismatched = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        userTurn,
        { role: "assistant", content: null, tool_calls: first.body.choices[0].message.tool_calls },
        { role: "tool", tool_call_id: "call_never_issued", content: "{}" },
      ],
    },
    conversation,
  );

  assert.equal(mismatched.status, 409);
  assert.equal(mismatched.body.error.code, "tool_result_mismatch");
  // The rejected turn never reached the runtime.
  assert.equal(runtime.observations.runs.length, 1);
});
