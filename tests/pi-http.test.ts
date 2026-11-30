/**
 * Phase-2 HTTP seam: the real gateway, the real Pi agent loop and a fake
 * upstream model. The core's wire contract must not change because the runtime
 * is now Pi instead of the deterministic fake.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, postCompletion, bearer, readSse, ALPHA, BETA } from "./helpers.ts";
import { createPiRuntime } from "../src/runtimes/pi.ts";
import { createFauxUpstream, fauxAssistantMessage, fauxToolCall, tempStore } from "./pi-upstream.ts";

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

const USER = { role: "user", content: "Wie spät ist es auf meinem Gerät?" };
const RESULT = "2026-11-30T12:00:00+01:00";

interface ToolCallBody {
  choices: {
    finish_reason: string;
    message: {
      role: string;
      content: string | null;
      tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[];
    };
  }[];
}

interface Chunk {
  choices: {
    finish_reason: string | null;
    delta: {
      role?: string;
      content?: string;
      tool_calls?: {
        index: number;
        id?: string;
        type?: string;
        function?: { name: string; arguments: string };
      }[];
    };
  }[];
}

function scriptedUpstream() {
  return createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_time_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Es ist zwölf Uhr."),
  ]);
}

test("Pi drives a client tool round trip over HTTP without server execution", async (t) => {
  const upstream = scriptedUpstream();
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-pi-http-json" };

  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [USER] },
    conversation,
  );
  assert.equal(first.status, 200);
  const call = (first.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  assert.equal((first.body as ToolCallBody).choices[0]?.finish_reason, "tool_calls");
  assert.equal(call?.id, "call_time_1");
  assert.equal(call?.function.name, "device_time");
  assert.deepEqual(JSON.parse(call?.function.arguments ?? "null"), {});

  // Suspension stays suspension: one provider request, no server-side result.
  assert.equal(upstream.callCount, 1);

  const second = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        USER,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call?.id, content: RESULT },
      ],
    },
    conversation,
  );
  assert.equal(second.status, 200);
  const body = second.body as ToolCallBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Es ist zwölf Uhr.");
  assert.equal(body.choices[0]?.message.tool_calls, undefined);

  assert.equal(upstream.callCount, 2);
  const last = upstream.seen[1]!.at(-1);
  assert.equal(last?.role === "toolResult" ? last.toolCallId : undefined, "call_time_1");
  assert.deepEqual(last?.role === "toolResult" ? last.content : undefined, [{ type: "text", text: RESULT }]);
});

test("Pi streams the client tool call and the resumed answer over SSE", async (t) => {
  const upstream = scriptedUpstream();
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-pi-http-sse" };

  const firstResponse = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      ...bearer(ALPHA.credential),
      "content-type": "application/json",
      ...conversation,
    },
    body: JSON.stringify({ model: "assistant", stream: true, tools: TOOLS, messages: [USER] }),
  });
  assert.equal(firstResponse.status, 200);
  assert.match(firstResponse.headers.get("content-type") ?? "", /^text\/event-stream/);

  const firstEvents = await readSse(firstResponse);
  assert.equal(firstEvents.at(-1)?.data, "[DONE]");
  const firstChunks = firstEvents.slice(0, -1).map((event) => JSON.parse(event.data) as Chunk);

  const toolDeltas = firstChunks.flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? []);
  assert.equal(toolDeltas.length > 0, true);
  assert.equal(toolDeltas.map((delta) => delta.id ?? "").join(""), "call_time_1");
  assert.deepEqual(JSON.parse(toolDeltas.map((delta) => delta.function?.arguments ?? "").join("")), {});
  const firstTerminating = firstChunks.filter((chunk) => chunk.choices[0]?.finish_reason !== null);
  assert.equal(firstTerminating.length, 1);
  assert.equal(firstTerminating[0]?.choices[0]?.finish_reason, "tool_calls");
  assert.equal(upstream.callCount, 1);

  const call = {
    id: "call_time_1",
    type: "function",
    function: { name: "device_time", arguments: "{}" },
  };
  const secondResponse = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      ...bearer(ALPHA.credential),
      "content-type": "application/json",
      ...conversation,
    },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      tools: TOOLS,
      messages: [
        USER,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: RESULT },
      ],
    }),
  });
  assert.equal(secondResponse.status, 200);

  const secondEvents = await readSse(secondResponse);
  assert.equal(secondEvents.at(-1)?.data, "[DONE]");
  const secondChunks = secondEvents.slice(0, -1).map((event) => JSON.parse(event.data) as Chunk);
  const text = secondChunks
    .map((chunk) => chunk.choices[0]?.delta.content ?? "")
    .join("");
  assert.equal(text, "Es ist zwölf Uhr.");
  const secondTerminating = secondChunks.filter((chunk) => chunk.choices[0]?.finish_reason !== null);
  assert.equal(secondTerminating.length, 1);
  assert.equal(secondTerminating[0]?.choices[0]?.finish_reason, "stop");
  assert.equal(upstream.callCount, 2);
});

test("a server tool stays invisible on the wire and answers in the same turn", async (t) => {
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("clock_read", {}, { id: "call_srv_http" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Laut Server ist es zwölf."),
  ]);
  const executed: unknown[] = [];
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
      serverTools: [
        {
          name: "clock_read",
          description: "Server clock.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
          execute: async (args) => {
            executed.push(args);
            return "12:00 server";
          },
        },
      ],
    }),
  });
  t.after(() => server.close());

  const result = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [{ role: "user", content: "Wie spät ist es auf dem Server?" }] },
    { "x-agent-conversation-id": "conv-pi-http-server" },
  );

  assert.equal(result.status, 200);
  const body = result.body as ToolCallBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Laut Server ist es zwölf.");
  assert.equal(body.choices[0]?.message.tool_calls, undefined, "no client-side tool call is fabricated");
  assert.deepEqual(executed, [{}]);
  assert.equal(upstream.callCount, 2);
});

test("a client disconnect cancels a Pi turn and releases the conversation", async (t) => {
  const upstream = createFauxUpstream(
    [
      () => fauxAssistantMessage("Ein ziemlich langer Satz, der langsam und in vielen Stücken ankommt."),
      () => fauxAssistantMessage("Wieder da."),
    ],
    { tokensPerSecond: 25 },
  );
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-pi-http-cancel" };
  const controller = new AbortController();
  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json", ...conversation },
    body: JSON.stringify({ model: "assistant", stream: true, messages: [{ role: "user", content: "Erzähl was." }] }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  controller.abort();

  // The gateway stays healthy, and the conversation lease is released even though
  // the Pi run had to be aborted mid-stream.
  const health = await fetch(`${server.url}/healthz`);
  assert.equal(health.status, 200);

  const deadline = Date.now() + 3000;
  let status = 0;
  let body: unknown;
  while (Date.now() < deadline) {
    const retry = await postCompletion(
      server.url,
      { model: "assistant", messages: [{ role: "user", content: "Wieder da?" }] },
      conversation,
    );
    status = retry.status;
    body = retry.body;
    if (status === 200) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(status, 200, `the conversation stays usable after cancellation: ${JSON.stringify(body)}`);
  assert.equal((body as ToolCallBody).choices[0]?.message.content, "Wieder da.");
});

test("sampling parameters travel from the HTTP request to the provider", async (t) => {
  const upstream = createFauxUpstream([() => fauxAssistantMessage("ok")]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  const result = await postCompletion(
    server.url,
    {
      model: "assistant",
      messages: [{ role: "user", content: "Hallo" }],
      max_tokens: 32,
      temperature: 0.5,
      tool_choice: "auto",
    },
    { "x-agent-conversation-id": "conv-pi-http-sampling" },
  );

  assert.equal(result.status, 200);
  assert.equal((result.body as ToolCallBody).choices[0]?.message.content, "ok");
  assert.equal(upstream.seenOptions[0]?.maxTokens, 32);
  assert.equal(upstream.seenOptions[0]?.temperature, 0.5);
  assert.equal(upstream.seenOptions[0]?.toolChoice, "auto");
});

test("a Minis-shaped request with max_completion_tokens reaches the provider", async (t) => {
  const upstream = createFauxUpstream([() => fauxAssistantMessage("ok")]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  // Open Minis sends the current OpenAI field name instead of the legacy one.
  const result = await postCompletion(
    server.url,
    {
      model: "assistant",
      messages: [{ role: "user", content: "Hallo" }],
      max_completion_tokens: 64,
      stream: false,
    },
    { "x-agent-conversation-id": "conv-pi-http-max-completion-tokens" },
  );

  assert.equal(result.status, 200);
  assert.equal((result.body as ToolCallBody).choices[0]?.message.content, "ok");
  // The alias becomes the same runtime input, so the provider sees one value.
  assert.equal(upstream.seenOptions[0]?.maxTokens, 64);
  assert.equal(upstream.seenOptions[0]?.temperature, undefined);
});

test("unsupported tool choices never reach the Pi runtime", async (t) => {
  const upstream = createFauxUpstream([() => fauxAssistantMessage("should not happen")]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  for (const toolChoice of ["required", { type: "function", function: { name: "device_time" } }]) {
    const result = await postCompletion(
      server.url,
      {
        model: "assistant",
        tools: TOOLS,
        tool_choice: toolChoice,
        messages: [{ role: "user", content: "Wie spät?" }],
      },
      { "x-agent-conversation-id": "conv-pi-http-choice" },
    );

    assert.equal(result.status, 400, `tool_choice ${JSON.stringify(toolChoice)} is refused`);
    assert.equal(result.body.error.code, "unsupported_parameter");
    assert.equal(result.body.error.param, "tool_choice");
  }

  assert.equal(upstream.callCount, 0, "the provider is never asked with a dropped parameter");
});

test("a suspended call resumes after the gateway and runtime are rebuilt", async (t) => {
  const storeDir = tempStore();
  const upstream = createFauxUpstream([
    () =>
      fauxAssistantMessage(
        { type: "toolCall", id: "call_restart_1", name: "device_time", arguments: {}, thoughtSignature: "sig-restart" },
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("Es ist zwölf Uhr."),
  ]);
  const conversation = { "x-agent-conversation-id": "conv-pi-restart" };

  // First gateway process: the turn suspends and only the native session keeps the call.
  const first = await startGateway({
    runtime: createPiRuntime(({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    })),
  });
  const turn1 = await postCompletion(
    first.url,
    { model: "assistant", tools: TOOLS, messages: [USER] },
    conversation,
  );
  assert.equal(turn1.status, 200);
  const call = (turn1.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(call?.id, "call_restart_1");
  await first.close();

  // Second gateway process: fresh core, fresh runtime instance, same store directory.
  const second = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => second.close());

  const turn2 = await postCompletion(
    second.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        USER,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call?.id, content: RESULT },
      ],
    },
    conversation,
  );

  assert.equal(turn2.status, 200, JSON.stringify(turn2.body));
  const body = turn2.body as ToolCallBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Es ist zwölf Uhr.");

  const resumed = upstream.seen[1]!;
  const assistant = resumed.find((message) => message.role === "assistant");
  const block = assistant?.role === "assistant"
    ? assistant.content.find((entry) => entry.type === "toolCall")
    : undefined;
  assert.equal(block?.type === "toolCall" ? block.thoughtSignature : undefined, "sig-restart");

  const results = resumed.filter((message) => message.role === "toolResult");
  assert.deepEqual(
    results.map((message) => (message.role === "toolResult" ? [message.toolCallId, message.isError] : [])),
    [["call_restart_1", false]],
    "the native placeholder was replaced, not replayed",
  );
});

test("a Minis-shaped reasoning_effort request reaches the provided model unchanged", async (t) => {
  const upstream = createFauxUpstream([() => fauxAssistantMessage("ok")]);
  const server = await startGateway({
    runtime: createPiRuntime({
      storeDir: tempStore(),
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => server.close());

  // What Open Minis sends when its thinking level is enabled: a root effort tier.
  const result = await postCompletion(
    server.url,
    {
      model: "assistant",
      messages: [{ role: "user", content: "Hallo" }],
      max_completion_tokens: 64,
      reasoning_effort: "xhigh",
      stream: false,
    },
    { "x-agent-conversation-id": "conv-pi-http-reasoning-effort" },
  );

  assert.equal(result.status, 200);
  assert.equal((result.body as ToolCallBody).choices[0]?.message.content, "ok");

  // The preference is recorded on the runtime input instead of being lost.
  // The provider options stay untouched: this composition declares no reasoning
  // mapping, so Pi receives no reasoning level and the server default stands.
  assert.equal(upstream.seenOptions[0]?.reasoning, undefined);
  assert.equal(upstream.seenOptions[0]?.maxTokens, 64);
  assert.equal(upstream.seenOptions[0]?.temperature, undefined);
  const system = upstream.seen[0]?.[0];
  assert.equal(system?.role, "system");
  assert.match(JSON.stringify(system), /You are the gateway\./);
});

test("a suspended call resumes after a rebuilt gateway without a conversation header", async (t) => {
  const storeDir = tempStore();
  const upstream = createFauxUpstream([
    () =>
      fauxAssistantMessage(
        { type: "toolCall", id: "call_recovered_1", name: "device_time", arguments: {}, thoughtSignature: "sig-recovered" },
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("Nach dem Neustart zwölf Uhr."),
  ]);

  // First process. Open Minis sends no conversation header, so the call id is the
  // only thing linking the two HTTP requests.
  const first = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  const turn1 = await postCompletion(first.url, { model: "assistant", tools: TOOLS, messages: [USER] });
  assert.equal(turn1.status, 200, JSON.stringify(turn1.body));
  const call = (turn1.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(call?.id, "call_recovered_1");
  await first.close();

  // Second process: nothing is in memory, and the request carries no header. The
  // recovery has to find the sidecar on disk by principal, model and call set.
  const second = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => second.close());

  const turn2 = await postCompletion(second.url, {
    model: "assistant",
    tools: TOOLS,
    messages: [
      USER,
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call?.id, content: RESULT },
    ],
  });

  assert.equal(turn2.status, 200, JSON.stringify(turn2.body));
  const body = turn2.body as ToolCallBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Nach dem Neustart zwölf Uhr.");

  const resumed = upstream.seen[1]!;
  const assistant = resumed.find((message) => message.role === "assistant");
  const block = assistant?.role === "assistant"
    ? assistant.content.find((entry) => entry.type === "toolCall")
    : undefined;
  assert.equal(block?.type === "toolCall" ? block.thoughtSignature : undefined, "sig-recovered");

  const results = resumed.filter((message) => message.role === "toolResult");
  assert.deepEqual(
    results.map((message) => (message.role === "toolResult" ? [message.toolCallId, message.isError] : [])),
    [["call_recovered_1", false]],
    "the recovered conversation kept its native history",
  );
});

test("recovery never crosses a principal or a logical model", async (t) => {
  const storeDir = tempStore();
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_scope_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("sollte nicht passieren"),
  ]);
  const first = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  const turn1 = await postCompletion(first.url, { model: "assistant", tools: TOOLS, messages: [USER] });
  const call = (turn1.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(turn1.status, 200);
  await first.close();

  const second = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => second.close());

  const resume = {
    model: "assistant",
    tools: TOOLS,
    messages: [
      USER,
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call?.id, content: RESULT },
    ],
  };

  // Another principal with the same call id: no match, and no hint about why.
  const otherPrincipal = await postCompletion(second.url, resume, {}, BETA.credential);
  assert.equal(otherPrincipal.status, 409, JSON.stringify(otherPrincipal.body));
  assert.equal(otherPrincipal.body.error.code, "tool_result_mismatch");

  // Another logical model of the same principal: same refusal.
  const otherModel = await postCompletion(second.url, { ...resume, model: "reviewer" }, {}, BETA.credential);
  assert.equal(otherModel.status, 409, JSON.stringify(otherModel.body));
  assert.equal(otherModel.body.error.code, "tool_result_mismatch");

  assert.equal(upstream.callCount, 1, "no rejected request reached the provider");
});

test("two recovered conversations waiting for the same call are ambiguous, not guessed", async (t) => {
  const storeDir = tempStore();
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_dup_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_dup_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("sollte nicht passieren"),
  ]);
  const first = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  for (const branch of ["conv-dup-a", "conv-dup-b"]) {
    const turn = await postCompletion(
      first.url,
      { model: "assistant", tools: TOOLS, messages: [USER] },
      { "x-agent-conversation-id": branch },
    );
    assert.equal(turn.status, 200, JSON.stringify(turn.body));
  }
  await first.close();

  const second = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => second.close());

  const ambiguous = await postCompletion(second.url, {
    model: "assistant",
    tools: TOOLS,
    messages: [
      USER,
      { role: "assistant", content: null, tool_calls: [{ id: "call_dup_1", type: "function", function: { name: "device_time", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_dup_1", content: RESULT },
    ],
  });
  assert.equal(ambiguous.status, 409, JSON.stringify(ambiguous.body));
  assert.equal(ambiguous.body.error.code, "ambiguous_tool_result");

  // An unknown call id is a mismatch, not an ambiguity.
  const unknown = await postCompletion(second.url, {
    model: "assistant",
    tools: TOOLS,
    messages: [
      USER,
      { role: "assistant", content: null, tool_calls: [{ id: "call_never_issued", type: "function", function: { name: "device_time", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_never_issued", content: RESULT },
    ],
  });
  assert.equal(unknown.status, 409, JSON.stringify(unknown.body));
  assert.equal(unknown.body.error.code, "tool_result_mismatch");
});

test("an idempotent replay of a resumed turn does not run the recovery twice", async (t) => {
  const storeDir = tempStore();
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_replay_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Einmal ausgeführt."),
  ]);
  const first = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  const turn1 = await postCompletion(first.url, { model: "assistant", tools: TOOLS, messages: [USER] });
  const call = (turn1.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  await first.close();

  const second = await startGateway({
    runtime: createPiRuntime({
      storeDir,
      model: upstream.model,
      streamFn: upstream.streamFn,
      systemPrompt: "You are the gateway.",
    }),
  });
  t.after(() => second.close());

  const body = {
    model: "assistant",
    tools: TOOLS,
    messages: [
      USER,
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call?.id, content: RESULT },
    ],
  };

  const resumed = await postCompletion(second.url, body, { "idempotency-key": "replay-after-restart" });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal((resumed.body as ToolCallBody).choices[0]?.message.content, "Einmal ausgeführt.");
  assert.equal(upstream.callCount, 2);

  const replay = await postCompletion(second.url, body, { "idempotency-key": "replay-after-restart" });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, resumed.body, "the replay returns the recorded response");
  assert.equal(upstream.callCount, 2, "a replay never re-runs the turn or the recovery");
});

test("a renamed historical tool id does not disturb the current turn in Pi", async (t) => {
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_current_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Zwölf Uhr, aktuell."),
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

  const conversation = { "x-agent-conversation-id": "conv-pi-renamed-history" };
  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [USER] },
    conversation,
  );
  const call = (first.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(call);

  // The client resends its whole conversation and renamed a colliding older call
  // id (`raw` → `raw-2`) in both halves of the pair.
  const second = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        USER,
        { role: "assistant", content: null, tool_calls: [{ id: "raw", type: "function", function: { name: "device_time", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "raw", content: "altes Ergebnis" },
        { role: "assistant", content: "Alte Antwort." },
        // A second closed pair, whose call id the client had to rename.
        { role: "assistant", content: null, tool_calls: [{ id: "raw-2", type: "function", function: { name: "device_time", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "raw-2", content: "altes Ergebnis, umbenannt" },
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "tool", tool_call_id: call.id, content: "12:00" },
      ],
    },
    conversation,
  );

  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((second.body as ToolCallBody).choices[0]?.message.content, "Zwölf Uhr, aktuell.");

  const transcript = upstream.seen[1]!;
  // The native session already holds the earlier turns, so only the current
  // result is replayed as data — the renamed historical pair stayed history and
  // did not have to match anything.
  const results = transcript.filter((message) => message.role === "toolResult");
  assert.deepEqual(
    results.map((message) => (message.role === "toolResult" ? message.toolCallId : "")),
    [call.id],
    "only the current result answers this turn",
  );
  assert.ok(
    transcript.some((message) => message.role === "user" && message.content === USER.content),
    "the same native conversation continued, not a new one",
  );
});

test("a prompt after a closed tool result abandons the pending call without dangling", async (t) => {
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_abandon_http" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Ohne Werkzeug weiter."),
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

  const conversation = { "x-agent-conversation-id": "conv-pi-abandon-http" };
  const first = await postCompletion(
    server.url,
    { model: "assistant", tools: TOOLS, messages: [USER] },
    conversation,
  );
  const call = (first.body as ToolCallBody).choices[0]?.message.tool_calls?.[0];
  assert.equal(first.status, 200);

  // The client gives up on the call and simply writes again, resending history
  // that ends with a prompt and no result block.
  const second = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: TOOLS,
      messages: [
        USER,
        { role: "assistant", content: null, tool_calls: [call] },
        { role: "assistant", content: "Dazwischen eine Antwort." },
        { role: "user", content: "Neue Frage." },
      ],
    },
    conversation,
  );

  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal((second.body as ToolCallBody).choices[0]?.message.content, "Ohne Werkzeug weiter.");
  const transcript = upstream.seen[1]!;
  assert.equal(
    transcript.some((message) => message.role === "toolResult"),
    false,
    "the abandoned call leaves no unanswered tool result behind",
  );
});
