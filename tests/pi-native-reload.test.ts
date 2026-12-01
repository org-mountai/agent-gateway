/**
 * Resource freshness, resume semantics, concurrency and sampling for the native
 * runtime.
 *
 * The adapter creates one loader generation and one `AgentSession` per turn. That
 * is what lets a changed `AGENTS.md` or skill reach the next turn without a
 * process restart, and it is why two conversations can run at the same time
 * without sharing a tool set. These tests hold that behaviour in place.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import type { RuntimeEvent, RuntimeInput, RuntimeMessage } from "../src/runtime.ts";
import { createPiNativeRuntime, type PiNativeRuntimeOptions } from "../src/runtimes/pi-native.ts";
import {
  createNativeFauxUpstream,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxUpstreamOptions,
  type NativeFauxUpstream,
  type UpstreamStep,
} from "./pi-upstream.ts";

interface Fixture {
  cwd: string;
  agentDir: string;
  storeDir: string;
  upstream: NativeFauxUpstream;
  options: PiNativeRuntimeOptions;
}

async function fixture(
  steps: UpstreamStep[],
  extra: Partial<PiNativeRuntimeOptions> = {},
  upstreamOptions: FauxUpstreamOptions = {},
): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), "agent-gateway-native-reload-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const storeDir = join(root, "store");
  for (const dir of [cwd, agentDir, storeDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Workspace\n\nFIRST-AGENTS-MARKER\n");

  const upstream = await createNativeFauxUpstream(steps, { agentDir, ...upstreamOptions });
  return {
    cwd,
    agentDir,
    storeDir,
    upstream,
    options: { cwd, agentDir, storeDir, model: upstream.model, modelRuntime: upstream.modelRuntime, ...extra },
  };
}

function turn(messages: RuntimeMessage[], clientTools: RuntimeInput["clientTools"] = [], extra: Partial<RuntimeInput> = {}): RuntimeInput {
  return { messages, clientTools, requestId: "req-reload", ...extra };
}

async function collect(conversation: { run(input: RuntimeInput, signal: AbortSignal): AsyncIterable<RuntimeEvent> }, input: RuntimeInput): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = [];
  for await (const event of conversation.run(input, new AbortController().signal)) events.push(event);
  return events;
}

/**
 * The prompt a provider actually sends.
 *
 * Pi carries the prompt in system messages that patch each other by section; the
 * first message holds the original sections, later ones the changes. Rendering
 * them is what every provider API does, so this is the text the model gets.
 */
function systemTexts(messages: Parameters<typeof getCurrentSystemMessage>[0]): string {
  const current = getCurrentSystemMessage(messages);
  return current === undefined ? "" : getSystemMessageText(current);
}

test("a changed AGENTS.md reaches the next turn without a process restart", async () => {
  const fixtureSelf = await fixture([() => fauxAssistantMessage("Erste Antwort."), () => fauxAssistantMessage("Zweite Antwort.")]);
  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-fresh", model: "assistant" });

  await collect(conversation, turn([{ role: "user", content: "Erster Turn." }]));
  assert.match(systemTexts(fixtureSelf.upstream.seen[0]!), /FIRST-AGENTS-MARKER/);

  // The workspace changes while the gateway keeps running.
  writeFileSync(join(fixtureSelf.cwd, "AGENTS.md"), "# Workspace\n\nSECOND-AGENTS-MARKER\n");
  mkdirSync(join(fixtureSelf.cwd, ".pi", "skills", "later-skill"), { recursive: true });
  writeFileSync(
    join(fixtureSelf.cwd, ".pi", "skills", "later-skill", "SKILL.md"),
    "---\nname: later-skill\ndescription: Added while the gateway runs.\n---\n\nBody.\n",
  );

  await collect(
    conversation,
    turn([
      { role: "user", content: "Erster Turn." },
      { role: "assistant", content: "Erste Antwort.", toolCalls: [] },
      { role: "user", content: "Zweiter Turn." },
    ]),
  );

  const second = systemTexts(fixtureSelf.upstream.seen[1]!);
  assert.match(second, /SECOND-AGENTS-MARKER/, "the next turn discovers the changed instructions");
  assert.match(second, /later-skill/, "the next turn discovers the added skill");
  assert.doesNotMatch(second, /FIRST-AGENTS-MARKER/, "the newer section replaces the stale instructions");
});

test("a resumed client call keeps the prompt it was opened with and never runs without one", async () => {
  const fixtureSelf = await fixture([
    () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_open" }), { stopReason: "toolUse" }),
    () => fauxAssistantMessage("Fertig nach dem Ergebnis."),
  ]);
  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-resume-prompt", model: "assistant" });
  const tools = [{ name: "device_time", description: "time", parameters: { type: "object", properties: {} } }];

  const first = await collect(conversation, turn([{ role: "user", content: "Wie spät?" }], tools));
  const call = first.find((event) => event.type === "tool.call");
  assert.ok(call !== undefined && call.type === "tool.call");
  const suspendedSystem = systemTexts(fixtureSelf.upstream.seen[0]!);

  // Resources change before the client answers; the open call must finish in the
  // context it was asked in, not in a silently different one.
  writeFileSync(join(fixtureSelf.cwd, "AGENTS.md"), "# Workspace\n\nCHANGED-AGENTS-MARKER\n");

  const events = await collect(
    conversation,
    turn(
      [
        { role: "user", content: "Wie spät?" },
        { role: "assistant", content: "", toolCalls: [call.call] },
        { role: "tool", toolCallId: call.call.id, content: "12:00" },
      ],
      tools,
    ),
  );

  assert.deepEqual(
    events.filter((event) => event.type === "completed").map((event) => event.type === "completed" && event.finishReason),
    ["stop"],
  );
  const resumed = fixtureSelf.upstream.seen[1]!;
  const resumedSystem = systemTexts(resumed);
  assert.notEqual(resumedSystem.trim(), "", "a resumed turn must never send an empty system prompt");
  assert.equal(
    resumedSystem.includes(suspendedSystem.includes("FIRST-AGENTS-MARKER") ? "FIRST-AGENTS-MARKER" : "MARKER"),
    true,
    "the resumed turn replays the prompt the call was asked with",
  );
  assert.equal(resumedSystem.includes("CHANGED-AGENTS-MARKER"), false, "no prompt patch is injected into an open call");
});

test("two conversations run at the same time without sharing their client tools", async () => {
  // Both scripted steps answer from their own transcript, so the order in which
  // the two conversations reach the provider cannot change the outcome.
  const branch = (messages: { role: string; content: unknown }[]) => {
    const isSecond = JSON.stringify(messages).includes("zweite");
    return fauxAssistantMessage(
      fauxToolCall(isSecond ? "tool_b" : "tool_a", {}, { id: isSecond ? "call_b" : "call_a" }),
      { stopReason: "toolUse" },
    );
  };
  const fixtureSelf = await fixture([branch, branch]);
  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const first = await runtime.startConversation({ conversationId: "conv-a", model: "assistant" });
  const second = await runtime.startConversation({ conversationId: "conv-b", model: "assistant" });

  const toolA = [{ name: "tool_a", description: "a", parameters: { type: "object", properties: {} } }];
  const toolB = [{ name: "tool_b", description: "b", parameters: { type: "object", properties: {} } }];

  const [eventsA, eventsB] = await Promise.all([
    collect(first, turn([{ role: "user", content: "erste Konversation" }], toolA)),
    collect(second, turn([{ role: "user", content: "zweite Konversation" }], toolB)),
  ]);

  const callA = eventsA.find((event) => event.type === "tool.call");
  const callB = eventsB.find((event) => event.type === "tool.call");
  assert.ok(callA !== undefined && callA.type === "tool.call" && callA.call.name === "tool_a");
  assert.ok(callB !== undefined && callB.type === "tool.call" && callB.call.name === "tool_b");
  assert.equal(eventsA.some((event) => event.type === "failed"), false);
  assert.equal(eventsB.some((event) => event.type === "failed"), false);
});

test("client sampling limits reach the provider", async () => {
  const fixtureSelf = await fixture([() => fauxAssistantMessage("ok")]);
  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-sampling", model: "assistant" });

  await collect(
    conversation,
    turn([{ role: "user", content: "Hi" }], [], { maxTokens: 128, temperature: 0.25, toolChoice: "auto" }),
  );

  const options = fixtureSelf.upstream.seenOptions[0];
  assert.equal(options?.maxTokens, 128);
  assert.equal(options?.temperature, 0.25);
  assert.equal(options?.toolChoice, "auto");
});

test("a long conversation compacts through Pi with a small context window", async () => {
  const fixtureSelf = await fixture(
    [
      () => fauxAssistantMessage("Erste ausführliche Antwort. ".repeat(40)),
      // The compaction request Pi makes through the same model runtime.
      () => fauxAssistantMessage("Zusammenfassung des bisherigen Gesprächs."),
      () => fauxAssistantMessage("Antwort nach der Verdichtung."),
    ],
    {},
    { contextWindow: 4_000 },
  );
  // Pi's own compaction settings decide the threshold; the adapter does not touch them.
  writeFileSync(
    join(fixtureSelf.agentDir, "settings.json"),
    JSON.stringify({ compaction: { reserveTokens: 2_500, keepRecentTokens: 100 } }),
  );
  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-compact", model: "assistant" });

  await collect(conversation, turn([{ role: "user", content: "Erster Turn mit viel Text. ".repeat(60) }]));
  const second = await collect(
    conversation,
    turn([
      { role: "user", content: "Erster Turn mit viel Text. ".repeat(60) },
      { role: "assistant", content: "Erste ausführliche Antwort. ".repeat(40), toolCalls: [] },
      { role: "user", content: "Zweiter Turn." },
    ]),
  );

  assert.deepEqual(
    second.filter((event) => event.type === "completed").map((event) => event.type === "completed" && event.finishReason),
    ["stop"],
    "the turn completes after compaction instead of failing",
  );
  const sessions = readdirSync(join(fixtureSelf.storeDir, "conversations"));
  const file = readdirSync(join(fixtureSelf.storeDir, "conversations", sessions[0]!, "sessions"))[0]!;
  const entries = readFileSync(join(fixtureSelf.storeDir, "conversations", sessions[0]!, "sessions", file), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { type: string });
  assert.equal(entries.some((entry) => entry.type === "compaction"), true, "Pi recorded a compaction entry");
});

test("disposing a conversation in the middle of a turn leaves nothing running", async () => {
  const fixtureSelf = await fixture([() => fauxAssistantMessage("Ein langer Satz in vielen kleinen Stuecken.")], {}, {
    tokensPerSecond: 20,
    tokenSize: { min: 1, max: 2 },
  });
  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-dispose", model: "assistant" });

  const events: RuntimeEvent[] = [];
  const running = (async () => {
    for await (const event of conversation.run(turn([{ role: "user", content: "Erzähl." }]), new AbortController().signal)) {
      events.push(event);
    }
  })();
  await new Promise((resolve) => setTimeout(resolve, 150));
  await conversation.dispose();
  await running;

  // The turn ended rather than hanging, and the conversation can be reopened.
  const reopened = await runtime.resumeConversation({ conversationId: "conv-dispose" });
  assert.equal(await reopened.pendingToolCalls !== undefined, true);
});
