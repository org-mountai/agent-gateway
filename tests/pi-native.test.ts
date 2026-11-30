/**
 * Native Pi runtime spike (Schritt A).
 *
 * These tests measure the adapter against the installed Pi 1.7.0 SDK, not
 * against a gateway-owned mock: a real `AgentSession` with Pi's own resource
 * discovery, a real native `SessionManager`, Pi's built-in tools in a throwaway
 * workspace, and Pi's official faux provider as the model. Everything the tests
 * touch lives in a temporary directory; no ~/.pi settings, credentials, skills
 * or vault paths take part.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import type { ClientToolDefinition, RuntimeEvent, RuntimeInput, RuntimeMessage } from "../src/runtime.ts";
import { createPiNativeRuntime, type PiNativeRuntimeOptions } from "../src/runtimes/pi-native.ts";
import {
  createNativeFauxUpstream,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxUpstreamOptions,
  type NativeFauxUpstream,
  type UpstreamStep,
} from "./pi-upstream.ts";

const AGENTS_MARKER = "NATIVE-AGENTS-MARKER: the workspace instructions are loaded.";
const SKILL_MARKER = "native-spike-skill";
const NODE_APPENDIX = "NODE-APPENDIX-MARKER: this client extends the same agent.";

interface Fixture {
  root: string;
  cwd: string;
  agentDir: string;
  storeDir: string;
  upstream: NativeFauxUpstream;
  options: PiNativeRuntimeOptions;
}

/**
 * A throwaway host: workspace with its own AGENTS.md and skill, an empty Pi
 * config directory, and a store outside both.
 */
async function fixture(
  steps: UpstreamStep[],
  extra: Partial<PiNativeRuntimeOptions> = {},
  upstreamOptions: FauxUpstreamOptions = {},
): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "agent-gateway-native-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const storeDir = join(root, "store");
  for (const dir of [cwd, agentDir, storeDir]) mkdirSync(dir, { recursive: true });

  writeFileSync(join(cwd, "AGENTS.md"), `# Workspace\n\n${AGENTS_MARKER}\n`);
  mkdirSync(join(cwd, ".pi", "skills", SKILL_MARKER), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "skills", SKILL_MARKER, "SKILL.md"),
    `---\nname: ${SKILL_MARKER}\ndescription: Native discovery proof skill\n---\n\nSkill body.\n`,
  );

  const upstream = await createNativeFauxUpstream(steps, { agentDir, ...upstreamOptions });
  const options: PiNativeRuntimeOptions = {
    cwd,
    agentDir,
    storeDir,
    model: upstream.model,
    modelRuntime: upstream.modelRuntime,
    appendSystemPrompt: [NODE_APPENDIX],
    ...extra,
  };
  return { root, cwd, agentDir, storeDir, upstream, options };
}

function turn(messages: RuntimeMessage[], clientTools: ClientToolDefinition[] = []): RuntimeInput {
  return { messages, clientTools, requestId: "req-native-1" };
}

const scope = { principalId: "alpha", modelId: "assistant", clientConversationId: "conv" };

async function collect(
  conversation: { run(input: RuntimeInput, signal: AbortSignal): AsyncIterable<RuntimeEvent> },
  input: RuntimeInput,
  signal?: AbortSignal,
): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  for await (const event of conversation.run(input, signal ?? new AbortController().signal)) events.push(event);
  return events;
}

async function runTurn(
  options: PiNativeRuntimeOptions,
  conversationId: string,
  input: RuntimeInput,
): Promise<RuntimeEvent[]> {
  const runtime = createPiNativeRuntime(options);
  const conversation = await runtime.startConversation({
    conversationId,
    model: "assistant",
    scope: { ...scope, clientConversationId: conversationId },
  });
  return collect(conversation, input);
}

function onlyEvent<T extends RuntimeEvent["type"]>(
  events: RuntimeEvent[],
  type: T,
): Extract<RuntimeEvent, { type: T }> {
  const matching = events.filter((event): event is Extract<RuntimeEvent, { type: T }> => event.type === type);
  assert.equal(matching.length, 1, `expected exactly one ${type} event`);
  return matching[0]!;
}

/** The persisted routing metadata of the single conversation in a store. */
function readSidecar(storeDir: string): { sessionFile?: string; pendingToolCalls: { id: string; name: string }[] } {
  const conversations = join(storeDir, "conversations");
  const digests = readdirSync(conversations, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  assert.equal(digests.length, 1, "expected exactly one stored conversation");
  return JSON.parse(readFileSync(join(conversations, digests[0]!.name, "conversation.json"), "utf8"));
}

/**
 * The prompt text the provider receives.
 *
 * Pi's system message carries structured `sections` and an empty `content`; every
 * provider API renders them with `getSystemMessageText`. The faux provider hands
 * the abstract message through unchanged, so the test renders it the same way a
 * real provider does instead of reading fields the wire contract never had.
 */
function systemText(messages: { role: string }[]): string {
  return messages
    .flatMap((message) => (message.role === "system" ? [getSystemMessageText(message as never)] : []))
    .join("\n");
}

test("native discovery loads the workspace's own instructions and skills, with the node appendix below Pi's prompt", async () => {
  const { upstream, options, storeDir, cwd } = await fixture([fauxAssistantMessage("Verstanden.")]);

  const events = await runTurn(options, "conv-discovery", turn([{ role: "user", content: "Was gilt hier?" }]));
  assert.deepEqual(onlyEvent(events, "completed").finishReason, "stop");

  const system = systemText(upstream.seen[0]!);
  // Pi's own prompt is the base...
  assert.match(system, /coding agent harness/i);
  assert.match(system, new RegExp(AGENTS_MARKER));
  assert.match(system, new RegExp(SKILL_MARKER));

  // ...and the server-side node context is one more section below it, never a
  // replacement: the discovered preamble and workspace instructions keep theirs.
  const message = upstream.seen[0]!.find((entry) => entry.role === "system");
  assert.equal(message?.role, "system");
  const sections = message?.role === "system" ? message.sections : undefined;
  assert.ok(sections !== undefined, "a native session sends structured prompt sections");
  assert.match(sections["preamble"] ?? "", /coding agent harness/i);
  assert.match(sections["project_context"] ?? "", new RegExp(AGENTS_MARKER));
  assert.match(sections["skills"] ?? "", new RegExp(SKILL_MARKER));
  assert.match(sections["addendum"] ?? "", new RegExp(NODE_APPENDIX));

  assert.ok(onlyEvent(events, "usage").usage.total_tokens > 0, "the turn reports Pi's usage");

  const sidecar = readSidecar(storeDir);
  assert.ok(sidecar.sessionFile?.startsWith(storeDir), "the native session must live in the store");
  assert.ok(!sidecar.sessionFile?.startsWith(cwd), "the native session must not live in the workspace");
});

test("Pi's built-in tools stay available and act in the configured working directory", async () => {
  const { upstream, options, cwd } = await fixture([
    () =>
      fauxAssistantMessage(
        fauxToolCall("bash", { command: "printf native-shell > shell.txt && pwd" }, { id: "call_bash" }),
        { stopReason: "toolUse" },
      ),
    () => fauxAssistantMessage("Die Datei ist geschrieben."),
  ]);

  const events = await runTurn(options, "conv-native-tools", turn([{ role: "user", content: "Schreib eine Datei." }]));

  assert.equal(upstream.callCount, 2, "a server-side tool must loop back to the model");
  assert.equal(
    readFileSync(join(cwd, "shell.txt"), "utf8"),
    "native-shell",
    "the command wrote its relative path into the workspace",
  );

  assert.equal(onlyEvent(events, "server_tool.started").name, "bash");
  assert.equal(onlyEvent(events, "server_tool.finished").isError, false);
  assert.deepEqual(onlyEvent(events, "completed").finishReason, "stop");

  // The model really saw the tool result, which is what "the tool ran here" means.
  const last = upstream.seen[1]!.at(-1);
  assert.equal(last?.role, "toolResult");
  assert.equal(last?.role === "toolResult" ? last.toolCallId : undefined, "call_bash");
  // What this proves is the cwd of a harmless command. Pi's bash is the
  // deployment's own shell, not a sandbox: escaping the directory is intended
  // behaviour of the tool and is not tested away here.
  const result = JSON.stringify(last?.role === "toolResult" ? last.content : undefined);
  assert.equal(result.includes(cwd), true, "the command ran with the workspace as its cwd");
});

test("a client-owned call is forwarded to the client and never executed on the server", async () => {
  const { upstream, options, storeDir, cwd } = await fixture([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_device" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("sollte nie erreicht werden"),
  ]);

  const events = await runTurn(
    options,
    "conv-client-tool",
    turn([{ role: "user", content: "Wie spät ist es?" }], [
      {
        name: "device_time",
        description: "Current local time on the client device.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    ]),
  );

  const call = onlyEvent(events, "tool.call").call;
  assert.equal(call.id, "call_device");
  assert.equal(call.name, "device_time");
  assert.deepEqual(JSON.parse(call.arguments), {});

  // Suspension stays suspension: the blocked call ends the run, one request only.
  assert.equal(upstream.callCount, 1);
  assert.deepEqual(onlyEvent(events, "completed").finishReason, "tool_calls");
  assert.equal(events.some((event) => event.type === "failed"), false);
  assert.equal(
    events.some((event) => event.type === "server_tool.started" && event.name === "device_time"),
    false,
    "a client-owned call must never be reported as server work",
  );
  assert.equal(existsSync(join(cwd, "DEVICE-TIME-RAN")), false, "the client tool must not run locally");
  assert.deepEqual(readSidecar(storeDir).pendingToolCalls.map((entry) => entry.id), ["call_device"]);
});

test("a client tool that names a native Pi tool is refused instead of silently replacing it", async () => {
  const { upstream, options, storeDir } = await fixture([fauxAssistantMessage("darf nicht laufen")]);

  const events = await runTurn(
    options,
    "conv-collision",
    turn([{ role: "user", content: "Nimm bash." }], [
      { name: "bash", description: "client bash", parameters: { type: "object", properties: {} } },
    ]),
  );

  const failure = onlyEvent(events, "failed");
  assert.equal(failure.error.code, "tool_name_conflict");
  assert.match(failure.error.message, /bash/);
  assert.equal(upstream.callCount, 0, "an ambiguous tool owner must stop the turn before any request");
  assert.equal(existsSync(join(storeDir, "conversations")), false, "no session may be opened");
});

test("a pending client call resumes after a restart with the client's real result", async () => {
  const first = await fixture([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_resume" }), { stopReason: "toolUse" }),
  ]);
  const conversationScope = { ...scope, clientConversationId: "conv-resume" };
  const firstEvents = await runTurn(
    first.options,
    "conv-resume",
    turn([{ role: "user", content: "Wie spät ist es?" }], [
      { name: "device_time", description: "time", parameters: { type: "object", properties: {} } },
    ]),
  );
  assert.deepEqual(onlyEvent(firstEvents, "completed").finishReason, "tool_calls");
  const call = onlyEvent(firstEvents, "tool.call").call;
  const sessionFile = readSidecar(first.storeDir).sessionFile!;

  // A restarted process: new runtime, new model provider, same store.
  const second = await createNativeFauxUpstream([() => fauxAssistantMessage("Es ist zwölf Uhr.")], {
    agentDir: first.agentDir,
  });
  const runtime = createPiNativeRuntime({ ...first.options, model: second.model, modelRuntime: second.modelRuntime });

  assert.ok(runtime.pendingConversations, "the native runtime must locate pending conversations");
  assert.deepEqual(await runtime.pendingConversations(conversationScope, [call.id]), ["conv-resume"]);
  const conversation = await runtime.resumeConversation({ conversationId: "conv-resume" });
  assert.ok(conversation.pendingToolCalls, "a native conversation must report its open calls");
  assert.deepEqual(
    await conversation.pendingToolCalls(),
    [{ id: "call_resume", name: "device_time", arguments: "{}" }],
    "the pending call must come from the store, not from memory",
  );

  const events = await collect(
    conversation,
    turn(
      [
        { role: "user", content: "Wie spät ist es?" },
        { role: "assistant", content: "", toolCalls: [call] },
        { role: "tool", toolCallId: call.id, content: "2026-11-30T12:00:00+01:00" },
      ],
      [{ name: "device_time", description: "time", parameters: { type: "object", properties: {} } }],
    ),
  );

  assert.deepEqual(onlyEvent(events, "completed").finishReason, "stop");
  const last = second.seen[0]!.at(-1);
  assert.equal(last?.role, "toolResult");
  assert.equal(last?.role === "toolResult" ? last.toolCallId : undefined, "call_resume");
  assert.deepEqual(last?.role === "toolResult" ? last.content : undefined, [
    { type: "text", text: "2026-11-30T12:00:00+01:00" },
  ]);

  // The active branch carries the client's result, not Pi's blocked placeholder.
  const reopened = SessionManager.open(sessionFile, join(first.storeDir, "conversations"));
  const results = reopened
    .getBranch()
    .flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
  assert.equal(results.length, 1);
  assert.equal(results[0]?.toolCallId, "call_resume");
  assert.equal(results[0]?.isError, false);
});

test("an aborted turn leaves no trace, so a retry is not duplicated", async () => {
  const { options, storeDir, upstream } = await fixture(
    [
      () => fauxAssistantMessage("Ein langer Satz, der in kleinen Stuecken und sehr langsam ankommt."),
      () => fauxAssistantMessage("Beim zweiten Versuch."),
    ],
    {},
    { tokensPerSecond: 20, tokenSize: { min: 1, max: 2 } },
  );

  const runtime = createPiNativeRuntime(options);
  const conversation = await runtime.startConversation({
    conversationId: "conv-abort",
    model: "assistant",
    scope: { ...scope, clientConversationId: "conv-abort" },
  });

  const input = turn([{ role: "user", content: "Erzähl was." }]);
  const controller = new AbortController();
  const first: RuntimeEvent[] = [];
  const running = (async () => {
    for await (const event of conversation.run(input, controller.signal)) first.push(event);
  })();
  await new Promise((resolve) => setTimeout(resolve, 250));
  controller.abort();
  await running;

  assert.equal(onlyEvent(first, "failed").error.code, "request_aborted");
  assert.ok(
    first.some((event) => event.type === "text.delta"),
    "text must stream before the abort, not arrive in one piece",
  );

  const sessionFile = readSidecar(storeDir).sessionFile;
  assert.ok(sessionFile !== undefined, "the aborted turn must still name its session");
  const reopened = SessionManager.open(sessionFile, join(storeDir, "conversations"));
  const persisted = reopened.getBranch().flatMap((entry) => (entry.type === "message" ? [entry.message.role] : []));
  assert.deepEqual(persisted, ["system", "user", "assistant"], "the attempt stays in the session file as history");

  // The model's context, however, must not contain the failed attempt.
  const contextRoles = reopened.buildSessionContext().messages.map((message) => message.role);
  assert.deepEqual(contextRoles, ["system"], "an aborted turn must not reach the model's context");

  // A retry with the same input is one turn, not two.
  const retry = await collect(conversation, input);
  assert.deepEqual(onlyEvent(retry, "completed").finishReason, "stop");
  const retried = SessionManager.open(sessionFile, join(storeDir, "conversations"))
    .buildSessionContext()
    .messages.filter((message) => message.role === "user");
  assert.equal(retried.length, 1, "the retried request must appear exactly once in context");
  assert.equal(upstream.callCount, 2);
});

test("client text that looks like a Pi command stays text", async () => {
  const { upstream, options } = await fixture([() => fauxAssistantMessage("Das war nur Text.")]);

  const events = await runTurn(options, "conv-command-text", turn([{ role: "user", content: "/compact" }]));

  assert.deepEqual(onlyEvent(events, "completed").finishReason, "stop");
  const last = upstream.seen[0]!.at(-1);
  assert.equal(last?.role, "user");
  // The user's characters reach the model, instead of Pi executing its own command.
  assert.equal(
    last?.role === "user" ? JSON.stringify(last.content).includes("/compact") : false,
    true,
    "a chat client's text must not be expanded as a Pi command",
  );
});
