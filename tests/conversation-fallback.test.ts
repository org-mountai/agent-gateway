/**
 * Real-client finding: Open Minis does not send `X-Agent-Conversation-Id`, so a
 * tool result arrives without a conversation reference. The gateway then has to
 * locate the one conversation this principal and logical model already left open
 * on exactly these tool-call ids — and refuse everything that is not exactly one.
 *
 * The tool id locates a conversation inside an authenticated principal's own
 * namespace. It never authenticates anything and never crosses a principal or a
 * logical model.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { startGateway, postCompletion, ALPHA, BETA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";
import { createPiRuntime } from "../src/runtimes/pi.ts";
import { createFauxUpstream, fauxAssistantMessage, fauxToolCall, tempStore } from "./pi-upstream.ts";

const SHELL_EXECUTE = [
  {
    type: "function",
    function: {
      name: "shell_execute",
      description: "Run a command on the device.",
      parameters: { type: "object", properties: { command: { type: "string" } } },
    },
  },
];

const MINIS_ARGS = { command: "apple-device info --compact" };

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

function conversationIdOf(result: { headers: Headers }): string | null {
  return result.headers.get("x-agent-conversation-id");
}

test("a Minis-shaped tool round trip without a conversation header resumes the same native conversation", async (t) => {
  const storeDir = tempStore();
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("shell_execute", MINIS_ARGS, { id: "call_00_minis" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Laut Geräteauskunft läuft macOS."),
  ]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  const userTurn = { role: "user", content: "Wie ist der Zustand meines Geräts?" };

  // Turn 1: no conversation header, exactly as Open Minis sends it.
  const first = await postCompletion(server.url, { model: "assistant", tools: SHELL_EXECUTE, messages: [userTurn] });
  assert.equal(first.status, 200);
  const call = (first.body as CompletionBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(call?.id, "call_00_minis");
  assert.equal(call?.function.name, "shell_execute");

  const assigned = conversationIdOf(first);
  assert.equal(typeof assigned, "string");
  assert.notEqual(assigned?.length, 0);

  // Turn 2: still no header, only the tool result identifies the conversation.
  const second = await postCompletion(server.url, {
    model: "assistant",
    tools: SHELL_EXECUTE,
    messages: [
      userTurn,
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: "call_00_minis", content: '{"os":"macOS"}' },
    ],
  });

  assert.equal(second.status, 200);
  const body = second.body as CompletionBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Laut Geräteauskunft läuft macOS.");

  // The resumed request reports the conversation it was matched to.
  assert.equal(conversationIdOf(second), assigned);

  // One native conversation, not two: the fallback must not open a second branch.
  assert.deepEqual(readdirSync(join(storeDir, "conversations")).length, 1);
  assert.equal(upstream.callCount, 2);

  // The provider saw the client's own result as the last message of the same branch.
  const resumed = upstream.seen[1] ?? [];
  const last = resumed.at(-1) as { role: string; toolCallId?: string } | undefined;
  assert.equal(last?.role, "toolResult");
  assert.equal(last?.toolCallId, "call_00_minis");
  // The tool ran on the device, never on the server.
  assert.equal(
    JSON.stringify(upstream.seen).includes("server_tool"),
    false,
  );
});

test("a tool result for an unknown call id is still rejected without a header", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    tools: SHELL_EXECUTE,
    messages: [
      { role: "assistant", content: null, tool_calls: [
        { id: "call_00_unknown", type: "function", function: { name: "shell_execute", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call_00_unknown", content: '{"os":"macOS"}' },
    ],
  });

  assert.equal(result.status, 409);
  assert.equal(result.body.error.code, "tool_result_mismatch");
  // Nothing was started to guess at.
  assert.equal(runtime.observations.started.length, 0);
});

test("two candidate conversations on the same call id are refused as ambiguous", async (t) => {
  const storeDir = tempStore();
  // The same provider-side call id twice: only the pending set can tell the
  // conversations apart, and here it cannot.
  const duplicate = () =>
    fauxAssistantMessage(fauxToolCall("shell_execute", MINIS_ARGS, { id: "call_00_dup" }), { stopReason: "toolUse" });
  const upstream = createFauxUpstream([duplicate, duplicate]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  for (const prompt of ["erste Unterhaltung", "zweite Unterhaltung"]) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      tools: SHELL_EXECUTE,
      messages: [{ role: "user", content: prompt }],
    });
    assert.equal(result.status, 200);
  }
  assert.equal(readdirSync(join(storeDir, "conversations")).length, 2);

  const ambiguous = await postCompletion(server.url, {
    model: "assistant",
    tools: SHELL_EXECUTE,
    messages: [
      { role: "assistant", content: null, tool_calls: [
        { id: "call_00_dup", type: "function", function: { name: "shell_execute", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call_00_dup", content: '{"os":"macOS"}' },
    ],
  });

  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.body.error.code, "ambiguous_tool_result");
  // Refusing to guess: neither conversation was advanced.
  assert.equal(upstream.callCount, 2);
});

test("a tool id never matches across principals or logical models", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const userTurn = { role: "user", content: "tool:shell_execute {\"command\":\"apple-device info --compact\"}" };
  const first = await postCompletion(server.url, { model: "assistant", tools: SHELL_EXECUTE, messages: [userTurn] });
  assert.equal(first.status, 200);
  const call = (first.body as CompletionBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(call?.function.name, "shell_execute");

  const transcript = [
    { role: "user", content: "Wie ist der Zustand meines Geräts?" },
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call?.id, content: '{"os":"macOS"}' },
  ];

  // Another principal, same logical model.
  const otherPrincipal = await postCompletion(
    server.url,
    { model: "assistant", tools: SHELL_EXECUTE, messages: transcript },
    {},
    BETA.credential,
  );
  assert.equal(otherPrincipal.status, 409);
  assert.equal(otherPrincipal.body.error.code, "tool_result_mismatch");

  // Same principal, another logical model.
  const otherModel = await postCompletion(
    server.url,
    { model: "reviewer", tools: SHELL_EXECUTE, messages: transcript },
    {},
    BETA.credential,
  );
  assert.equal(otherModel.status, 409);
  assert.equal(otherModel.body.error.code, "tool_result_mismatch");

  // The legitimate owner is unaffected.
  const owner = await postCompletion(server.url, { model: "assistant", tools: SHELL_EXECUTE, messages: transcript });
  assert.equal(owner.status, 200);
  assert.equal(runtime.observations.started.length, 1);
  assert.equal(runtime.observations.started[0], `${ALPHA.id}:assistant:${conversationIdOf(first)}`);
});

test("an explicit conversation id keeps the strict path and never falls back", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-explicit" };
  const userTurn = { role: "user", content: "tool:shell_execute {\"command\":\"apple-device info --compact\"}" };

  const first = await postCompletion(server.url, { model: "assistant", tools: SHELL_EXECUTE, messages: [userTurn] }, conversation);
  assert.equal(first.status, 200);
  const call = (first.body as CompletionBody).choices[0]?.message.tool_calls?.[0];

  const transcript = [
    { role: "user", content: "Wie ist der Zustand meines Geräts?" },
    { role: "assistant", content: null, tool_calls: [call] },
    { role: "tool", tool_call_id: call?.id, content: '{"os":"macOS"}' },
  ];

  // A different explicit conversation must not be silently retargeted to the one
  // that is actually waiting for this call.
  const wrong = await postCompletion(
    server.url,
    { model: "assistant", tools: SHELL_EXECUTE, messages: transcript },
    { "x-agent-conversation-id": "conv-somewhere-else" },
  );
  assert.equal(wrong.status, 409);
  assert.equal(wrong.body.error.code, "tool_result_mismatch");

  // The explicit path still works when the id is the right one.
  const right = await postCompletion(server.url, { model: "assistant", tools: SHELL_EXECUTE, messages: transcript }, conversation);
  assert.equal(right.status, 200);
  assert.equal(conversationIdOf(right), "conv-explicit");
  assert.equal(runtime.observations.started.length, 2);
});

test("a replayed tool-result request with an idempotency key stays a replay", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const userTurn = { role: "user", content: "tool:shell_execute {\"command\":\"apple-device info --compact\"}" };
  const first = await postCompletion(server.url, { model: "assistant", tools: SHELL_EXECUTE, messages: [userTurn] });
  assert.equal(first.status, 200);
  const call = (first.body as CompletionBody).choices[0]?.message.tool_calls?.[0];

  const resume = {
    model: "assistant",
    tools: SHELL_EXECUTE,
    messages: [
      { role: "user", content: "Wie ist der Zustand meines Geräts?" },
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call?.id, content: '{"os":"macOS"}' },
    ],
  };

  const key = { "idempotency-key": "minis-retry-1" };
  const resumed = await postCompletion(server.url, resume, key);
  assert.equal(resumed.status, 200);

  // The retry finds no pending call any more; it must replay, not fail to match.
  const replay = await postCompletion(server.url, resume, key);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, resumed.body);
  assert.equal(runtime.observations.runs.length, 2);
});
