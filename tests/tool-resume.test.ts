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

/**
 * Open Minis sends the whole conversation on every request and renames tool-call
 * ids that collide with an older one (`raw` becomes `raw-2`, in both halves of the
 * pair). A historical result therefore cannot match the id the gateway issued
 * back then. Only the final, current block of tool results is this turn's answer;
 * everything before it is closed history.
 */
test("only the trailing tool-result block is validated, not the whole history", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-tool-history" };
  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [{ role: "user", content: "tool:device_time" }] },
    conversation,
  );
  const call = first.body.choices[0]?.message.tool_calls?.[0];
  assert.equal(first.status, 200);
  assert.ok(call);

  const second = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        { role: "user", content: "alte Frage" },
        // Closed history: an older call whose id the client later renamed.
        { role: "assistant", content: null, tool_calls: [{ id: "raw", type: "function", function: { name: "device_time", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "raw", content: "altes Ergebnis" },
        { role: "assistant", content: "Alte Antwort." },
        { role: "user", content: "neue Frage" },
        { role: "assistant", content: null, tool_calls: [{ id: "raw-2", type: "function", function: { name: "device_time", arguments: "{}" } }] },
        // The renamed historic id answers no open call and must not be matched.
        { role: "tool", tool_call_id: "raw-2", content: "altes Ergebnis, umbenannt" },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "12:00" },
      ],
    },
    conversation,
  );

  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.choices[0]?.finish_reason, "stop");
  assert.equal(second.body.choices[0]?.message.content, "Tool result received: 12:00");
  const resumed = runtime.observations.runs[1];
  const lastMessage = resumed?.messages.at(-1);
  assert.equal(lastMessage?.role, "tool");
  assert.equal(lastMessage?.role === "tool" ? lastMessage.toolCallId : undefined, call.id);
});

test("a full history without a current result is not a tool answer at all", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-tool-history-prompt" };

  // A prompt after an old, already closed tool result: the trailing block is
  // empty, so nothing is validated and nothing is matched.
  const result = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        { role: "user", content: "alte Frage" },
        { role: "assistant", content: null, tool_calls: [{ id: "raw", type: "function", function: { name: "device_time", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "raw", content: "altes Ergebnis" },
        { role: "assistant", content: "Alte Antwort." },
        { role: "user", content: "neue Frage" },
      ],
    },
    conversation,
  );

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.choices[0]?.message.content, "neue Frage");
});

test("the trailing block still has to answer the pending calls exactly", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-tool-history-strict" };
  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [{ role: "user", content: "tool:device_time" }] },
    conversation,
  );
  const call = first.body.choices[0]?.message.tool_calls?.[0];
  assert.equal(first.status, 200);

  const history = [
    { role: "user", content: "alte Frage" },
    { role: "assistant", content: null, tool_calls: [{ id: "raw", type: "function", function: { name: "device_time", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "raw", content: "altes Ergebnis" },
    { role: "assistant", content: "Alte Antwort." },
  ];

  const unknownCurrent = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        ...history,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: "call_never_issued", content: "{}" },
      ],
    },
    conversation,
  );
  assert.equal(unknownCurrent.status, 409, JSON.stringify(unknownCurrent.body));
  assert.equal(unknownCurrent.body.error.code, "tool_result_mismatch");

  // The current block answers the pending call twice: ambiguous, not merged.
  const duplicate = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        ...history,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "12:00" },
        { role: "tool", tool_call_id: call.id, content: "12:01" },
      ],
    },
    conversation,
  );
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.error.code, "tool_result_mismatch");

  // The pending call is still open, so its own result is still accepted.
  const accepted = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        ...history,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "12:00" },
      ],
    },
    conversation,
  );
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
});
