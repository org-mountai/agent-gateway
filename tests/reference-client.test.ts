import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGateway, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";
import { ReferenceClient, loadTranscript, replayTranscript, type ToolDefinition } from "../client/reference-client.ts";

const TOOLS: ToolDefinition[] = [
  { type: "function", function: { name: "device_time", parameters: { type: "object", properties: {} } } },
];

const handlers = { device_time: () => "2026-11-30T00:00:00Z" };

test("the reference client drives a full client tool round trip and records it", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const directory = await mkdtemp(join(tmpdir(), "agent-gateway-"));
  const path = join(directory, "transcript.json");

  const client = new ReferenceClient({
    baseUrl: server.url,
    credential: ALPHA.credential,
    model: "assistant",
  });

  const outcomes = await client.runToolLoop(
    {
      messages: [{ role: "user", content: "tool:device_time {}" }],
      tools: TOOLS,
    },
    handlers,
  );

  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0]?.finishReason, "tool_calls");
  assert.equal(outcomes[0]?.toolCalls[0]?.function.name, "device_time");
  assert.equal(outcomes[1]?.finishReason, "stop");
  assert.equal(outcomes[1]?.text, "Tool result received: 2026-11-30T00:00:00Z");

  // Same conversation for both turns: the runtime started exactly one.
  assert.equal(runtime.observations.started.length, 1);
  assert.equal(client.conversationId !== null, true);

  const transcript = client.save(path);
  assert.equal(transcript.turns.length, 2);
  const recorded = await readFile(path, "utf8");
  assert.equal(recorded.includes(ALPHA.credential), false, "a transcript must never contain a credential");
  assert.equal(recorded.toLowerCase().includes("authorization"), false);
});

test("a recorded transcript replies offline without a gateway", async () => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });

  const directory = await mkdtemp(join(tmpdir(), "agent-gateway-"));
  const path = join(directory, "transcript.json");
  const client = new ReferenceClient({
    baseUrl: server.url,
    credential: ALPHA.credential,
    model: "assistant",
  });
  const live = await client.runToolLoop(
    { messages: [{ role: "user", content: "tool:device_time {}" }], tools: TOOLS },
    handlers,
  );
  client.save(path);
  await server.close();

  const replayed = replayTranscript(loadTranscript(path));

  assert.deepEqual(
    replayed.map((outcome) => outcome.text),
    live.map((outcome) => outcome.text),
  );
  assert.deepEqual(
    replayed.map((outcome) => outcome.toolCalls.map((call) => call.function.name)),
    live.map((outcome) => outcome.toolCalls.map((call) => call.function.name)),
  );
});

test("the reference client assembles streamed tool calls from delta fragments", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const client = new ReferenceClient({
    baseUrl: server.url,
    credential: ALPHA.credential,
    model: "assistant",
  });
  const outcomes = await client.runToolLoop(
    { messages: [{ role: "user", content: 'tool:device_time {"timezone":"Europe/Berlin"}' }], tools: TOOLS, stream: true },
    handlers,
  );

  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0]?.frames.at(-1), "[DONE]");
  const call = outcomes[0]?.toolCalls[0];
  assert.equal(call?.function.name, "device_time");
  assert.deepEqual(JSON.parse(call?.function.arguments ?? "null"), { timezone: "Europe/Berlin" });
  assert.equal(outcomes[1]?.text, "Tool result received: 2026-11-30T00:00:00Z");
  assert.equal(runtime.observations.serverToolExecutions.length, 0);
});
