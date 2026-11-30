/**
 * The per-turn budget for server tool results.
 *
 * A deployment that composes tools which return stored data needs a bound on how
 * much of that data can enter one turn. The bound belongs to a *turn*, not to a
 * deployment-wide tool object: two conversations running at the same time must
 * never consume each other's budget.
 *
 * These tests drive the real Pi agent loop against Pi's faux provider and read
 * the transcript the model was actually asked to continue from.
 */
import test from "node:test";
import assert from "node:assert/strict";
import type { Message } from "@earendil-works/pi-ai";
import { createPiRuntime } from "../src/runtimes/pi.ts";
import type { RuntimeEvent, ServerTool } from "../src/runtime.ts";
import { createFauxUpstream, fauxAssistantMessage, fauxToolCall, tempStore } from "./pi-upstream.ts";

const LIMIT = 64 * 1024;
const HALF = 40 * 1024;

function constantTool(payload: string, name = "stored_read"): ServerTool {
  return {
    name,
    description: "Returns a fixed payload; stands in for a stored-data tool.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => payload,
  };
}

async function collect(events: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> {
  const collected: RuntimeEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

function toolResults(transcript: Message[]): { id: string; text: string }[] {
  const results: { id: string; text: string }[] = [];
  for (const message of transcript) {
    if (message.role !== "toolResult") continue;
    const text = message.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    results.push({ id: message.toolCallId, text });
  }
  return results;
}

test("a per-turn budget truncates a later server result and says so", async (t) => {
  const payload = "x".repeat(HALF);
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("stored_read", {}, { id: "call_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage(fauxToolCall("stored_read", {}, { id: "call_2" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Beides gelesen."),
  ]);
  const runtime = createPiRuntime({
    storeDir: tempStore(),
    model: upstream.model,
    streamFn: upstream.streamFn,
    systemPrompt: "You are the gateway.",
    serverTools: [constantTool(payload)],
    serverToolBudgetBytes: LIMIT,
  });
  const conversation = await runtime.startConversation({ conversationId: "conv-budget", model: "assistant" });
  t.after(() => conversation.dispose());

  const events = await collect(
    conversation.run(
      {
        messages: [{ role: "user", content: "Lies beide Dateien." }],
        clientTools: [],
        requestId: "req-budget",
      },
      new AbortController().signal,
    ),
  );

  assert.equal(events.filter((event) => event.type === "completed").length, 1);
  // Both executions succeeded on the server; only what reaches the model is bounded.
  assert.equal(events.filter((event) => event.type === "server_tool.finished" && !event.isError).length, 2);

  const results = toolResults(upstream.seen.at(-1)!);
  assert.deepEqual(results.map((result) => result.id), ["call_1", "call_2"]);

  const [first, second] = results;
  assert.equal(first!.text, payload, "the first result fits the budget and stays intact");
  assert.equal(Buffer.byteLength(first!.text, "utf8"), HALF);

  const remaining = LIMIT - HALF;
  const data = second!.text.slice(0, remaining);
  const marker = second!.text.slice(remaining);
  assert.equal(data, "x".repeat(remaining), "the second result is cut exactly at the remaining budget");
  assert.equal(Buffer.byteLength(second!.text.slice(0, remaining), "utf8"), remaining);
  assert.match(marker, /agent-gateway: .*truncated/);
  assert.match(marker, new RegExp(String(LIMIT)), "the marker names the budget it hit");
});

test("two concurrent turns spend independent budgets", async (t) => {
  // The same step function for every provider request: a transcript without a
  // tool result asks for the tool, one with a result finishes. That makes the
  // response independent of the order in which the two turns reach the model.
  const step = (transcript: Message[]) =>
    transcript.some((message) => message.role === "toolResult")
      ? fauxAssistantMessage("Fertig.")
      : fauxAssistantMessage(fauxToolCall("stored_read", {}, { id: "call_big" }), { stopReason: "toolUse" });

  const payload = "y".repeat(HALF);
  const upstream = createFauxUpstream([step, step, step, step]);
  const runtime = createPiRuntime({
    storeDir: tempStore(),
    model: upstream.model,
    streamFn: upstream.streamFn,
    systemPrompt: "You are the gateway.",
    serverTools: [
      {
        ...constantTool(payload),
        execute: async () => {
          // Overlap the two turns: both tools are in flight at the same time.
          await new Promise((resolve) => setTimeout(resolve, 25));
          return payload;
        },
      },
    ],
    serverToolBudgetBytes: LIMIT,
  });
  const first = await runtime.startConversation({ conversationId: "conv-parallel-a", model: "assistant" });
  const second = await runtime.startConversation({ conversationId: "conv-parallel-b", model: "assistant" });
  t.after(async () => {
    await first.dispose();
    await second.dispose();
  });

  const input = (requestId: string) => ({
    messages: [{ role: "user" as const, content: "Lies die Datei." }],
    clientTools: [],
    requestId,
  });

  await Promise.all([
    collect(first.run(input("req-parallel-a"), new AbortController().signal)),
    collect(second.run(input("req-parallel-b"), new AbortController().signal)),
  ]);

  const seen = upstream.seen.map((transcript) => toolResults(transcript));
  const perConversation = seen.filter((results) => results.length === 1);
  assert.equal(perConversation.length, 2, "each turn saw exactly its own tool result");
  for (const results of perConversation) {
    assert.equal(results[0]!.text, payload, "a parallel turn cannot spend another turn's budget");
  }
});

test("without a configured budget a server result is passed through unchanged", async (t) => {
  const payload = "z".repeat(3 * LIMIT);
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("stored_read", {}, { id: "call_uncapped" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Fertig."),
  ]);
  const runtime = createPiRuntime({
    storeDir: tempStore(),
    model: upstream.model,
    streamFn: upstream.streamFn,
    systemPrompt: "You are the gateway.",
    serverTools: [constantTool(payload)],
  });
  const conversation = await runtime.startConversation({ conversationId: "conv-nocap", model: "assistant" });
  t.after(() => conversation.dispose());

  await collect(
    conversation.run(
      { messages: [{ role: "user", content: "Lies." }], clientTools: [], requestId: "req-nocap" },
      new AbortController().signal,
    ),
  );

  const results = toolResults(upstream.seen.at(-1)!);
  assert.equal(results.length, 1);
  assert.equal(results[0]!.text, payload);
});

test("the budget counts UTF-8 bytes and never splits a code point", async (t) => {
  const payload = "ä".repeat(20); // 40 bytes, 20 code points
  const upstream = createFauxUpstream([
    () => fauxAssistantMessage(fauxToolCall("stored_read", {}, { id: "call_umlaut" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Fertig."),
  ]);
  const runtime = createPiRuntime({
    storeDir: tempStore(),
    model: upstream.model,
    streamFn: upstream.streamFn,
    systemPrompt: "You are the gateway.",
    serverTools: [constantTool(payload)],
    serverToolBudgetBytes: 33,
  });
  const conversation = await runtime.startConversation({ conversationId: "conv-utf8", model: "assistant" });
  t.after(() => conversation.dispose());

  await collect(
    conversation.run(
      { messages: [{ role: "user", content: "Lies." }], clientTools: [], requestId: "req-utf8" },
      new AbortController().signal,
    ),
  );

  const text = toolResults(upstream.seen.at(-1)!)[0]!.text;
  const data = "ä".repeat(16);
  assert.equal(text.slice(0, data.length), data, "16 whole code points fit into 33 bytes");
  assert.equal(Buffer.byteLength(text, "utf8") > 32, true);
  assert.match(text.slice(data.length), /truncated/);
  assert.equal(text.includes("\uFFFD"), false, "no replacement character from a split code point");
});
