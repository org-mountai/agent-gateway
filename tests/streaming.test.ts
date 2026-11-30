import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, bearer, readSse, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

const TEXT = "Grüße 🌍 — streamed über SSE!";

test("POST /v1/chat/completions streams text deltas as SSE", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: TEXT }],
    }),
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);

  const events = await readSse(response);
  assert.equal(events.at(-1)?.data, "[DONE]");

  const chunks = events
    .slice(0, -1)
    .map((event) => JSON.parse(event.data) as {
      id: string;
      object: string;
      model: string;
      choices: { index: number; delta: Record<string, unknown>; finish_reason: string | null }[];
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    });

  // One identity across the stream, and every chunk is a chat.completion.chunk.
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, 1);
  assert.match(chunks[0]?.id ?? "", /^chatcmpl_/);
  for (const chunk of chunks) {
    assert.equal(chunk.object, "chat.completion.chunk");
    assert.equal(chunk.model, "assistant");
    assert.equal(chunk.choices.length, 1);
    assert.equal(chunk.choices[0]?.index, 0);
  }

  // The first chunk announces the role; the rest carry content only.
  assert.deepEqual(chunks[0]?.choices[0]?.delta, { role: "assistant", content: "" });

  const deltas = chunks
    .slice(1)
    .map((chunk) => chunk.choices[0]?.delta["content"])
    .filter((content): content is string => typeof content === "string");

  assert.equal(deltas.join(""), TEXT);
  assert.equal(deltas.length > 1, true, "long text must arrive in several deltas");
  for (const delta of deltas) {
    // No lone surrogates: a delta may never split one grapheme's code points.
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(delta), false);
  }

  const last = chunks.at(-1);
  assert.equal(last?.choices[0]?.finish_reason, "stop");

  const finishedChunks = chunks.filter((chunk) => chunk.choices[0]?.finish_reason !== null);
  assert.equal(finishedChunks.length, 1, "exactly one chunk terminates the stream");
  assert.equal(runtime.observations.runs.length, 1);

  // Usage rides on the terminating chunk, and on no other chunk.
  assert.deepEqual(
    chunks.filter((chunk) => chunk.usage !== undefined).map((chunk) => chunk.id),
    [last?.id],
  );
  const usage = last?.usage;
  assert.equal(typeof usage?.prompt_tokens, "number");
  assert.equal(typeof usage?.completion_tokens, "number");
  assert.equal(usage?.prompt_tokens, 7, "the fake runtime reports its own prompt count");
  assert.equal(usage?.total_tokens, usage.prompt_tokens + (usage?.completion_tokens ?? 0));
});

interface StreamChunk {
  id: string;
  choices: { delta: Record<string, unknown>; finish_reason: string | null }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

async function streamChunks(
  url: string,
  body: Record<string, unknown>,
): Promise<{ status: number; chunks: StreamChunk[]; done: string | undefined }> {
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status !== 200) {
    return { status: response.status, chunks: [], done: undefined };
  }
  const events = await readSse(response);
  return {
    status: response.status,
    chunks: events
      .filter((event) => event.data !== "[DONE]")
      .map((event) => JSON.parse(event.data) as StreamChunk),
    done: events.at(-1)?.data,
  };
}

test("a Minis-shaped stream request with include_usage keeps the usage chunk", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await streamChunks(server.url, {
    model: "assistant",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: TEXT }],
  });

  assert.equal(result.status, 200);
  assert.equal(result.done, "[DONE]");

  const deltas = result.chunks
    .map((chunk) => chunk.choices[0]?.delta["content"])
    .filter((content): content is string => typeof content === "string");
  assert.equal(deltas.join(""), TEXT);

  const withUsage = result.chunks.filter((chunk) => chunk.usage !== undefined);
  assert.equal(withUsage.length, 1, "usage rides on exactly one chunk");
  assert.equal(withUsage[0], result.chunks.at(-1), "usage rides on the terminating chunk");
  assert.equal(withUsage[0]?.usage?.prompt_tokens, 7);
  assert.equal(runtime.observations.runs.length, 1);
});

test("include_usage false suppresses usage without changing the deltas", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await streamChunks(server.url, {
    model: "assistant",
    stream: true,
    stream_options: { include_usage: false },
    messages: [{ role: "user", content: TEXT }],
  });

  assert.equal(result.status, 200);
  assert.equal(result.done, "[DONE]");
  assert.deepEqual(
    result.chunks.filter((chunk) => chunk.usage !== undefined),
    [],
    "no chunk may carry usage",
  );

  const deltas = result.chunks
    .map((chunk) => chunk.choices[0]?.delta["content"])
    .filter((content): content is string => typeof content === "string");
  assert.equal(deltas.join(""), TEXT);

  // The turn still terminates with a finish reason; only the usage report is gone.
  const finished = result.chunks.filter((chunk) => chunk.choices[0]?.finish_reason !== null);
  assert.equal(finished.length, 1);
  assert.equal(finished[0]?.choices[0]?.finish_reason, "stop");
});

test("omitting stream_options keeps the existing usage behaviour", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await streamChunks(server.url, {
    model: "assistant",
    stream: true,
    messages: [{ role: "user", content: TEXT }],
  });

  assert.equal(result.status, 200);
  assert.equal(result.done, "[DONE]");
  assert.equal(result.chunks.at(-1)?.usage?.prompt_tokens, 7);
});
