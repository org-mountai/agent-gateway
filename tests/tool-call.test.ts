import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, bearer, readSse, ALPHA } from "./helpers.ts";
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

test("a client tool call is returned to the client and never executed on the server", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      tools: TOOLS,
      messages: [{ role: "user", content: 'tool:device_time {"timezone":"Europe/Berlin"}' }],
    }),
  });

  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    choices: {
      finish_reason: string;
      message: {
        role: string;
        content: string | null;
        tool_calls: { id: string; type: string; function: { name: string; arguments: string } }[];
      };
    }[];
  };

  assert.equal(body.choices[0]?.finish_reason, "tool_calls");
  assert.equal(body.choices[0]?.message.role, "assistant");
  assert.equal(body.choices[0]?.message.content, null);

  const calls = body.choices[0]?.message.tool_calls ?? [];
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.type, "function");
  assert.equal(calls[0]?.function.name, "device_time");
  assert.deepEqual(JSON.parse(calls[0]?.function.arguments ?? "null"), { timezone: "Europe/Berlin" });

  // The gateway forwarded the tool definitions to the runtime as client-owned...
  assert.deepEqual(runtime.observations.runs[0]?.clientTools, [
    {
      name: "device_time",
      description: "Current local time on the device.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  ]);
  // ...and nothing ran on the server: no fabricated result, no execution.
  assert.deepEqual(runtime.observations.serverToolExecutions, []);
});

test("a client tool call is streamed as indexed delta.tool_calls", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      tools: TOOLS,
      messages: [{ role: "user", content: 'tool:device_time {"timezone":"Europe/Berlin"}' }],
    }),
  });

  assert.equal(response.status, 200);
  const events = await readSse(response);
  assert.equal(events.at(-1)?.data, "[DONE]");

  const chunks = events.slice(0, -1).map(
    (event) =>
      JSON.parse(event.data) as {
        choices: {
          finish_reason: string | null;
          delta: {
            tool_calls?: {
              index: number;
              id?: string;
              type?: string;
              function?: { name: string; arguments: string };
            }[];
          };
        }[];
      },
  );

  const toolDeltas = chunks.flatMap((chunk) => chunk.choices[0]?.delta.tool_calls ?? []);
  assert.equal(toolDeltas.length > 0, true);
  assert.equal(toolDeltas[0]?.index, 0);
  assert.equal(toolDeltas[0]?.type, "function");
  assert.equal(toolDeltas[0]?.function?.name, "device_time");

  // Arguments are only meaningful once every fragment has been assembled.
  const assembledId = toolDeltas.map((delta) => delta.id ?? "").join("");
  const assembledArguments = toolDeltas.map((delta) => delta.function?.arguments ?? "").join("");
  assert.equal(assembledId.startsWith("call_"), true);
  assert.deepEqual(JSON.parse(assembledArguments), { timezone: "Europe/Berlin" });

  const terminating = chunks.filter((chunk) => chunk.choices[0]?.finish_reason !== null);
  assert.equal(terminating.length, 1);
  assert.equal(terminating[0]?.choices[0]?.finish_reason, "tool_calls");
  assert.deepEqual(runtime.observations.serverToolExecutions, []);
});
