/**
 * The native Pi runtime behind the public HTTP contract.
 *
 * Same wire tests as the fake and explicit runtimes, only the runtime changes:
 * a real `AgentSession`, Pi's own discovery and tools, and Pi's faux provider as
 * the model. Every fixture lives in a temporary directory, so no real workspace,
 * credential or model is involved.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { ALPHA, TEST_VERSION, bearer, postCompletion, readSse } from "./helpers.ts";
import { createGateway, type Gateway } from "../src/server.ts";
import type { GatewayConfig } from "../src/config.ts";
import { createPiNativeRuntime, type PiNativeRuntimeOptions } from "../src/runtimes/pi-native.ts";
import {
  createNativeFauxUpstream,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxUpstreamOptions,
  type NativeFauxUpstream,
  type UpstreamStep,
} from "./pi-upstream.ts";

const TOOLS = [
  {
    type: "function",
    function: {
      name: "device_time",
      description: "Current local time on the client device.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
];

const USER = { role: "user", content: "Wie spät ist es auf meinem Gerät?" };
const RESULT = "2026-11-30T12:00:00+01:00";

interface CompletionBody {
  choices: {
    finish_reason: string;
    message: {
      role: string;
      content: string | null;
      tool_calls?: { id: string; type: string; function: { name: string; arguments: string } }[];
    };
  }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface Host {
  root: string;
  cwd: string;
  agentDir: string;
  storeDir: string;
  upstream: NativeFauxUpstream;
  options: PiNativeRuntimeOptions;
}

/** A throwaway host: workspace instructions, empty Pi config, private store. */
async function host(steps: UpstreamStep[], upstreamOptions: FauxUpstreamOptions = {}): Promise<Host> {
  const root = mkdtempSync(join(tmpdir(), "agent-gateway-native-http-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const storeDir = join(root, "store");
  for (const dir of [cwd, agentDir, storeDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Workspace\n\nNATIVE-HTTP-AGENTS-MARKER\n");

  const upstream = await createNativeFauxUpstream(steps, { agentDir, ...upstreamOptions });
  const options: PiNativeRuntimeOptions = {
    cwd,
    agentDir,
    storeDir,
    model: upstream.model,
    modelRuntime: upstream.modelRuntime,
    appendSystemPrompt: ["NODE-APPENDIX-MARKER"],
  };
  return { root, cwd, agentDir, storeDir, upstream, options };
}

interface Running {
  gateway: Gateway;
  url: string;
  close(): Promise<void>;
}

async function listen(runtime: GatewayConfig["runtime"], overrides: Partial<GatewayConfig> = {}): Promise<Running> {
  const gateway = createGateway({
    version: TEST_VERSION,
    principals: [ALPHA],
    models: [{ id: "assistant" }],
    runtime,
    ...overrides,
  });
  const { url } = await gateway.listen({ host: "127.0.0.1", port: 0 });
  return { gateway, url, close: () => gateway.close() };
}

/** The routing metadata the aborted turn must have written, once it exists. */
async function waitForSidecar(storeDir: string): Promise<string> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const conversations = join(storeDir, "conversations");
    const digests = existsSync(conversations)
      ? readdirSync(conversations, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      : [];
    const path = digests[0] === undefined ? undefined : join(conversations, digests[0].name, "conversation.json");
    if (path !== undefined && existsSync(path)) return path;
    await sleep(10);
  }
  throw new Error("timed out waiting for the conversation metadata");
}

function serverOf(host: Host): GatewayConfig["runtime"] {
  return createPiNativeRuntime(host.options);
}

test("native mode answers a JSON completion with text and usage", async (t) => {
  const fixture = await host([() => fauxAssistantMessage("Es ist zwölf Uhr.")]);
  const server = await listen(serverOf(fixture));
  t.after(() => server.close());

  const result = await postCompletion(server.url, { model: "assistant", messages: [USER] }, {
    "x-agent-conversation-id": "conv-native-json",
  });
  assert.equal(result.status, 200);
  const body = result.body as CompletionBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Es ist zwölf Uhr.");
  assert.equal(body.choices[0]?.message.tool_calls, undefined);
  assert.ok((body.usage?.total_tokens ?? 0) > 0, "native usage is reported on the wire");
});

test("native mode streams text over SSE", async (t) => {
  const fixture = await host([() => fauxAssistantMessage("Es ist zwölf Uhr.")], {
    tokensPerSecond: 500,
    tokenSize: { min: 1, max: 2 },
  });
  const server = await listen(serverOf(fixture));
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: "Wie spät?" }],
    }),
  });
  assert.equal(response.status, 200);

  const events = await readSse(response);
  const deltas = events
    .filter((event) => event.data !== "[DONE]")
    .map((event) => JSON.parse(event.data) as { choices: { delta?: { content?: string } }[] })
    .flatMap((chunk) => chunk.choices.map((choice) => choice.delta?.content ?? ""))
    .join("");
  assert.equal(deltas, "Es ist zwölf Uhr.");
  assert.ok(events.length > 2, "text arrives in more than one frame");
  assert.equal(events.at(-1)?.data, "[DONE]");
});

test("native mode forwards a client tool call and resumes the same conversation", async (t) => {
  const fixture = await host([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_time_1" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Es ist zwölf Uhr."),
  ]);
  const server = await listen(serverOf(fixture));
  t.after(() => server.close());

  const conversation = { "x-agent-conversation-id": "conv-native-tool" };
  const first = await postCompletion(server.url, { model: "assistant", tools: TOOLS, messages: [USER] }, conversation);
  assert.equal(first.status, 200);
  const call = (first.body as CompletionBody).choices[0]?.message.tool_calls?.[0];
  assert.equal((first.body as CompletionBody).choices[0]?.finish_reason, "tool_calls");
  assert.equal(call?.function.name, "device_time");
  // Suspension stays suspension: one provider request, nothing executed here.
  assert.equal(fixture.upstream.callCount, 1);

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
  const body = second.body as CompletionBody;
  assert.equal(body.choices[0]?.finish_reason, "stop");
  assert.equal(body.choices[0]?.message.content, "Es ist zwölf Uhr.");
  assert.equal(fixture.upstream.callCount, 2);
});

test("native mode recovers a suspended call after a real runtime restart, without a conversation header", async (t) => {
  const first = await host([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_restart" }), { stopReason: "toolUse" }),
  ]);
  const before = await listen(serverOf(first));
  const conversation = { "x-agent-conversation-id": "conv-native-restart" };
  const suspended = await postCompletion(
    before.url,
    { model: "assistant", tools: TOOLS, messages: [USER] },
    conversation,
  );
  assert.equal(suspended.status, 200);
  const call = (suspended.body as CompletionBody).choices[0]?.message.tool_calls?.[0];
  await before.close();

  // A restarted process: new provider, new runtime, same store.
  const second = await createNativeFauxUpstream([() => fauxAssistantMessage("Nach dem Neustart.")], {
    agentDir: first.agentDir,
  });
  const restarted = createPiNativeRuntime({ ...first.options, model: second.model, modelRuntime: second.modelRuntime });
  const after = await listen(restarted);
  t.after(() => after.close());

  const resumed = await postCompletion(after.url, {
    model: "assistant",
    tools: TOOLS,
    messages: [
      USER,
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call?.id, content: RESULT },
    ],
  });
  assert.equal(resumed.status, 200);
  assert.equal((resumed.body as CompletionBody).choices[0]?.message.content, "Nach dem Neustart.");
  assert.equal(second.callCount, 1);
});

test("native mode requires the bearer credential", async () => {
  const fixture = await host([() => fauxAssistantMessage("darf nicht laufen")]);
  const server = await listen(serverOf(fixture));
  try {
    const unauthorized = await fetch(`${server.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "assistant", messages: [USER] }),
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(fixture.upstream.callCount, 0);
  } finally {
    await server.close();
  }
});

test("a client disconnect cancels the native turn without leaving a pending call", async (t) => {
  const fixture = await host([() => fauxAssistantMessage("Ein langer Satz, der in kleinen Stuecken ankommt.")], {
    tokensPerSecond: 20,
    tokenSize: { min: 1, max: 2 },
  });
  const server = await listen(serverOf(fixture));
  t.after(() => server.close());

  const controller = new AbortController();
  const response = await fetch(`${server.url}/v1/chat/completions`, {
    method: "POST",
    headers: { ...bearer(ALPHA.credential), "content-type": "application/json" },
    body: JSON.stringify({ model: "assistant", stream: true, messages: [USER] }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  await reader.read();
  controller.abort();

  // The gateway stays healthy, and the aborted turn left nothing open.
  const health = await fetch(`${server.url}/healthz`);
  assert.equal(health.status, 200);

  const sidecarPath = await waitForSidecar(fixture.storeDir);
  const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as { pendingToolCalls: unknown[] };
  assert.deepEqual(sidecar.pendingToolCalls, [], "a cancelled turn leaves no pending call");
});

test("a repeated idempotency key replays the native answer without a second provider request", async (t) => {
  const fixture = await host([() => fauxAssistantMessage("Einmal beantwortet.")]);
  const server = await listen(serverOf(fixture));
  t.after(() => server.close());

  const body = { model: "assistant", messages: [USER] };
  const headers = { "x-agent-conversation-id": "conv-native-idem", "idempotency-key": "key-native-1" };
  const first = await postCompletion(server.url, body, headers);
  const second = await postCompletion(server.url, body, headers);

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(fixture.upstream.callCount, 1, "the replay must not reach the model again");
});

test("a client tool that names a native Pi tool is a 400 before any runtime work", async (t) => {
  const fixture = await host([() => fauxAssistantMessage("darf nicht laufen")]);
  const server = await listen(serverOf(fixture));
  t.after(() => server.close());

  const reserved = await serverOf(fixture).reservedToolNames?.();
  assert.ok(reserved?.includes("bash"), "the runtime reserves the session's registered tool names");

  const result = await postCompletion(server.url, {
    model: "assistant",
    tools: [
      { type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } },
    ],
    messages: [USER],
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.error?.code, "tool_name_conflict");
  assert.equal(fixture.upstream.callCount, 0, "no provider request may start");
  assert.equal(
    existsSync(join(fixture.storeDir, "conversations")),
    false,
    "no conversation session may be opened for a refused request",
  );
});
