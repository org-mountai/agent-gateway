import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, bearer, postCompletion, readSse, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

const KEY = "idem-7f3c9a";

test("a repeated idempotency key replays the recorded response without running again", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const body = { model: "assistant", messages: [{ role: "user", content: "Hallo Idempotenz" }] };
  const headers = { "idempotency-key": KEY };

  const first = await postCompletion(server.url, body, headers);
  const second = await postCompletion(server.url, body, headers);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(second.headers.get("x-agent-conversation-id"), first.headers.get("x-agent-conversation-id"));
  // The recorded response is replayed; the runtime is not asked a second time.
  assert.equal(runtime.observations.runs.length, 1);
});

test("a repeated idempotency key with a different body is a conflict", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const first = await postCompletion(
    server.url,
    { model: "assistant", messages: [{ role: "user", content: "first" }] },
    { "idempotency-key": KEY },
  );
  assert.equal(first.status, 200);

  const conflicting = await postCompletion(
    server.url,
    { model: "assistant", messages: [{ role: "user", content: "different" }] },
    { "idempotency-key": KEY },
  );

  assert.equal(conflicting.status, 409);
  assert.equal(conflicting.body.error.code, "idempotency_conflict");
  assert.equal(runtime.observations.runs.length, 1);
});

test("a streamed response is replayed from its recorded frames", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const request = () =>
    fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        ...bearer(ALPHA.credential),
        "content-type": "application/json",
        "idempotency-key": KEY,
      },
      body: JSON.stringify({
        model: "assistant",
        stream: true,
        messages: [{ role: "user", content: "Streaming replay" }],
      }),
    });

  const firstEvents = await readSse(await request());
  const replayResponse = await request();
  const replayEvents = await readSse(replayResponse);

  assert.match(replayResponse.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.deepEqual(replayEvents, firstEvents);
  assert.equal(replayEvents.at(-1)?.data, "[DONE]");

  // A replay must reproduce the terminating chunk including its usage report.
  const terminated = JSON.parse(replayEvents.at(-2)?.data ?? "{}") as {
    choices?: { finish_reason: string | null }[];
    usage?: { prompt_tokens: number; total_tokens: number };
  };
  assert.notEqual(terminated.choices?.[0]?.finish_reason, null);
  assert.equal(typeof terminated.usage?.prompt_tokens, "number");
  assert.equal(runtime.observations.runs.length, 1);
});

test("a duplicate that arrives while the first request is in progress is rejected", async (t) => {
  const runtime = createFakeRuntime({ chunkDelayMs: 25 });
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const body = {
    model: "assistant",
    stream: true,
    messages: [{ role: "user", content: "Ein etwas längerer Text für ein laufendes Turn." }],
  };
  const headers = {
    ...bearer(ALPHA.credential),
    "content-type": "application/json",
    "idempotency-key": KEY,
  };

  const inFlight = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(inFlight.status, 200);

  const duplicate = await postCompletion(server.url, body, { "idempotency-key": KEY });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, "request_in_progress");

  // Drain the first stream so the test does not leave work running.
  await inFlight.text();
  assert.equal(runtime.observations.runs.length, 1);
});
