import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { startGateway, bearer, postCompletion, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";
import type { AgentRuntime, RuntimeConversation, RuntimeEvent } from "../src/runtime.ts";

const LONG_TEXT = "Dies ist ein längerer Text, der in mehreren Deltas ankommt und abgebrochen wird.";

/**
 * Mimics the native Pi adapter: when the signal aborts, it emits its own
 * generic 502 `request_aborted` event instead of letting the gateway's stated
 * timeout reason surface. The gateway must still answer 504 `request_timeout`.
 */
function abortShadowingRuntime(): AgentRuntime {
  const base = createFakeRuntime({ chunkDelayMs: 40 });
  const shadow = (conversation: RuntimeConversation): RuntimeConversation => ({
    reference: conversation.reference,
    dispose: () => conversation.dispose(),
    async *run(input, signal): AsyncGenerator<RuntimeEvent> {
      for await (const event of conversation.run(input, signal)) yield event;
      if (signal.aborted) {
        yield {
          type: "failed",
          error: { code: "request_aborted", message: "The run was aborted before it completed." },
        };
      }
    },
  });
  return {
    startConversation: async (input) => shadow(await base.startConversation(input)),
    resumeConversation: async (reference) => shadow(await base.resumeConversation(reference)),
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("a client disconnect cancels the running turn", async (t) => {
  const runtime = createFakeRuntime({ chunkDelayMs: 20 });
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const controller = new AbortController();
  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: LONG_TEXT }],
    }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  controller.abort();

  await waitFor(() => runtime.observations.aborts > 0, "the runtime to observe the abort");
  assert.equal(runtime.observations.aborts > 0, true);

  // The gateway stays healthy and keeps serving other requests.
  const health = await fetch(`${server.url}/healthz`);
  assert.equal(health.status, 200);
});

test("cancellation while the runtime is deciding on a tool leaves no pending call", async (t) => {
  const runtime = createFakeRuntime({ chunkDelayMs: 30 });
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-cancel-tool" };
  const controller = new AbortController();
  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      tools: [{ type: "function", function: { name: "device_time", parameters: { type: "object" } } }],
      messages: [{ role: "user", content: "tool:device_time {}" }],
    }),
    signal: controller.signal,
  });
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  controller.abort();
  await waitFor(() => runtime.observations.aborts > 0, "the runtime to observe the abort");

  // A client that invents a result for a call it never received is rejected:
  // cancellation must not be recorded as a successful tool call.
  const fabricated = await postCompletion(
    server.url,
    {
      model: "assistant",
      tools: [{ type: "function", function: { name: "device_time", parameters: { type: "object" } } }],
      messages: [
        { role: "user", content: "tool:device_time {}" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_invented", type: "function", function: { name: "device_time", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_invented", content: "{}" },
      ],
    },
    conversation,
  );
  assert.equal(fabricated.status, 409);
  assert.equal(fabricated.body.error.code, "tool_result_mismatch");
});

test("a turn that exceeds its time budget fails explicitly", async (t) => {
  const runtime = createFakeRuntime({ chunkDelayMs: 40 });
  const server = await startGateway({ runtime, limits: { requestTimeoutMs: 50 } });
  t.after(() => server.close());

  const json = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: LONG_TEXT }],
  });
  assert.equal(json.status, 504);
  assert.equal(json.body.error.code, "request_timeout");

  const sse = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: LONG_TEXT }],
    }),
  });
  const text = await sse.text();
  const frames = text
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((frame) => frame.length > 0);

  // A truncated stream must never look like a successful one.
  assert.equal(frames.includes("[DONE]"), true);
  const failure = frames
    .filter((frame) => frame !== "[DONE]")
    .map((frame) => JSON.parse(frame) as { error?: { code: string } })
    .find((frame) => frame.error !== undefined);
  assert.equal(failure?.error?.code, "request_timeout");
});

test("a runtime's generic abort does not hide the gateway timeout in JSON or SSE", async (t) => {
  const server = await startGateway({
    runtime: abortShadowingRuntime(),
    limits: { requestTimeoutMs: 50 },
  });
  t.after(() => server.close());

  const json = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: LONG_TEXT }],
  });
  assert.equal(json.status, 504);
  assert.equal(json.body.error.code, "request_timeout");

  const sse = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: LONG_TEXT }],
    }),
  });
  const text = await sse.text();
  const frames = text
    .split("\n\n")
    .map((frame) => frame.replace(/^data: /, "").trim())
    .filter((frame) => frame.length > 0);
  const failure = frames
    .filter((frame) => frame !== "[DONE]")
    .map((frame) => JSON.parse(frame) as { error?: { code: string } })
    .find((frame) => frame.error !== undefined);
  assert.equal(failure?.error?.code, "request_timeout");
});
