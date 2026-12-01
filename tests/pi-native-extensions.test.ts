/**
 * The native Pi runtime with Pi's built-in extensions.
 *
 * The CLI loads `codemode`, `tool_search` and MCP; an SDK session does not, so
 * this adapter adds them. These tests prove the integration against the real Pi
 * 1.7.0 extension code: registration and activation follow the deployment's
 * `defaultTools` setting, MCP tools reach the model, and a failing extension is
 * reported instead of silently shrinking the agent.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { McpExtensionOptions } from "@earendil-works/pi-coding-agent";
import type { RuntimeEvent, RuntimeInput } from "../src/runtime.ts";
import { createPiNativeRuntime, type PiNativeRuntimeOptions } from "../src/runtimes/pi-native.ts";
import { createFakeMcpServer } from "./mcp-fixture.ts";
import {
  createNativeFauxUpstream,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxUpstreamOptions,
  type NativeFauxUpstream,
  type UpstreamStep,
} from "./pi-upstream.ts";

interface Fixture {
  root: string;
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
  const root = mkdtempSync(join(tmpdir(), "agent-gateway-native-ext-"));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  const storeDir = join(root, "store");
  for (const dir of [cwd, agentDir, storeDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "# Workspace\n");

  const upstream = await createNativeFauxUpstream(steps, { agentDir, ...upstreamOptions });
  return {
    root,
    cwd,
    agentDir,
    storeDir,
    upstream,
    options: {
      cwd,
      agentDir,
      storeDir,
      model: upstream.model,
      modelRuntime: upstream.modelRuntime,
      ...extra,
    },
  };
}

async function runTurn(fixture: Fixture, input: RuntimeInput): Promise<RuntimeEvent[]> {
  const runtime = createPiNativeRuntime(fixture.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-ext", model: "assistant" });
  const events: RuntimeEvent[] = [];
  for await (const event of conversation.run(input, new AbortController().signal)) events.push(event);
  return events;
}

function turn(messages: RuntimeInput["messages"], clientTools: RuntimeInput["clientTools"] = []): RuntimeInput {
  return { messages, clientTools, requestId: "req-ext" };
}

/** An MCP config that a test hands to Pi's own MCP extension. */
function mcpConfig(exposure: "direct" | "codemode" | "deferred"): McpExtensionOptions["loadConfig"] {
  return () => ({
    errors: [],
    servers: [
      {
        name: "fixture",
        source: "<test>",
        scope: "extension",
        config: { type: "stdio", command: "fixture", exposure },
      },
    ],
  });
}

test("codemode and tool_search are registered always, and active only when the deployment enables them", async () => {
  const off = await fixture([() => fauxAssistantMessage("ok")]);
  await runTurn(off, turn([{ role: "user", content: "Hi" }]));
  const registeredOff = await createPiNativeRuntime(off.options).reservedToolNames?.();
  assert.ok(registeredOff?.includes("codemode"), "codemode is registered like the CLI registers it");
  assert.ok(registeredOff?.includes("tool_search"), "tool_search is registered like the CLI registers it");
  assert.equal(off.upstream.seenTools[0]?.includes("codemode"), false, "registered is not active");
  assert.equal(off.upstream.seenTools[0]?.includes("tool_search"), false, "registered is not active");

  const on = await fixture(
    [() => fauxAssistantMessage("ok")],
    {},
  );
  // The deployment's own setting decides activation; the adapter never rewrites it.
  writeFileSync(join(on.agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode", "+tool_search"] }));
  const runtimeOn = createPiNativeRuntime(on.options);
  const conversation = await runtimeOn.startConversation({ conversationId: "conv-on", model: "assistant" });
  for await (const _event of conversation.run(turn([{ role: "user", content: "Hi" }]), new AbortController().signal)) {
    // drained: the request is what this test looks at
  }
  assert.ok(on.upstream.seenTools[0]?.includes("codemode"), "the setting activates codemode");
  assert.ok(on.upstream.seenTools[0]?.includes("tool_search"), "the setting activates tool_search");
});

test("an MCP tool from a configured server reaches the model and runs through Pi's own pipeline", async () => {
  const server = createFakeMcpServer([
    {
      name: "echo",
      description: "Echo the given text.",
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      call: (args) => `echo: ${String(args["text"] ?? "")}`,
    },
  ]);
  const fixtureServer = await fixture(
    [
      () => fauxAssistantMessage(fauxToolCall("mcp__fixture__echo", { text: "hallo" }, { id: "call_mcp" }), {
        stopReason: "toolUse",
      }),
      () => fauxAssistantMessage("Der Server hat geantwortet."),
    ],
    { mcpOptions: { loadConfig: mcpConfig("direct"), createTransport: server.createTransport } },
  );

  const events = await runTurn(fixtureServer, turn([{ role: "user", content: "Nutze den Echo-Server." }]));

  assert.equal(fixtureServer.upstream.seenTools[0]?.includes("mcp__fixture__echo"), true, "the server's tool is declared");
  assert.deepEqual(server.calls, [{ name: "echo", args: { text: "hallo" } }]);
  assert.equal(server.connections >= 1, true, "the extension opened a transport");
  const started = events.filter((event) => event.type === "server_tool.started");
  assert.deepEqual(started.map((event) => event.type === "server_tool.started" && event.name), ["mcp__fixture__echo"]);
  assert.deepEqual(
    events.filter((event) => event.type === "completed").map((event) => event.type === "completed" && event.finishReason),
    ["stop"],
  );
  const result = fixtureServer.upstream.seen[1]!.at(-1);
  assert.equal(result?.role, "toolResult");
  assert.match(JSON.stringify(result?.role === "toolResult" ? result.content : undefined), /echo: hallo/);
});

test("a client tool cannot be displaced by a deployment extension's tool_call handler", async () => {
  const fixtureSelf = await fixture(
    [
      () => fauxAssistantMessage(fauxToolCall("device_time", {}, { id: "call_client" }), { stopReason: "toolUse" }),
      () => fauxAssistantMessage("sollte nicht erreicht werden"),
    ],
    {
      // A deployment handler that explicitly allows every call must not open a hole.
      extensionFactories: [
        (pi) => {
          pi.on("tool_call", () => ({ block: false }));
        },
      ],
    },
  );

  const events = await runTurn(
    fixtureSelf,
    turn([{ role: "user", content: "Wie spät?" }], [
      { name: "device_time", description: "time", parameters: { type: "object", properties: {} } },
    ]),
  );

  assert.equal(fixtureSelf.upstream.callCount, 1, "the blocked call ends the turn");
  assert.equal(events.some((event) => event.type === "tool.call"), true);
  assert.equal(events.some((event) => event.type === "failed"), false);
});

test("an extension that fails at session start fails the turn instead of shrinking the agent", async () => {
  const fixtureSelf = await fixture([() => fauxAssistantMessage("darf nicht laufen")], {
    extensionFactories: [
      (pi) => {
        pi.on("session_start", () => {
          throw new Error("fixture extension refused to start");
        });
      },
    ],
  });

  const runtime = createPiNativeRuntime(fixtureSelf.options);
  const conversation = await runtime.startConversation({ conversationId: "conv-broken", model: "assistant" });
  await assert.rejects(
    async () => {
      for await (const _event of conversation.run(
        turn([{ role: "user", content: "Hi" }]),
        new AbortController().signal,
      )) {
        // drained
      }
    },
    (error: unknown) => error instanceof Error && /extension|session start/i.test(error.message),
  );
  assert.equal(fixtureSelf.upstream.callCount, 0, "no provider request may happen without its extensions");
});

test("a real stdio MCP server from a temporary mcp.json is discovered and called", async () => {
  const serverScript = join(import.meta.dirname, "fixtures", "mcp-echo-server.mjs");
  // Pi's MCP extension resolves `mcp.json` from the process's agent directory;
  // composition points that variable at PI_NATIVE_AGENT_DIR. The test does the
  // same thing explicitly, so nothing outside the temporary directory is read.
  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  const fixtureStdio = await fixture([
    () => fauxAssistantMessage(fauxToolCall("mcp__stdio__echo", { text: "hallo" }, { id: "call_stdio" }), {
      stopReason: "toolUse",
    }),
    () => fauxAssistantMessage("Der lokale Server hat geantwortet."),
  ]);
  // Exactly the configuration a CLI user writes; only the paths are temporary.
  writeFileSync(
    join(fixtureStdio.agentDir, "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          stdio: {
            command: process.execPath,
            args: [serverScript],
            exposure: "direct",
            description: "A local echo server for tests.",
          },
        },
      },
      null,
      2,
    ),
  );

  process.env["PI_CODING_AGENT_DIR"] = fixtureStdio.agentDir;
  try {
    const events = await runTurn(fixtureStdio, turn([{ role: "user", content: "Nutze den lokalen Server." }]));

    assert.equal(
      fixtureStdio.upstream.seenTools[0]?.includes("mcp__stdio__echo"),
      true,
      "the tool of the spawned server is declared to the model",
    );
    const result = fixtureStdio.upstream.seen[1]!.at(-1);
    assert.equal(result?.role, "toolResult");
    assert.match(JSON.stringify(result?.role === "toolResult" ? result.content : undefined), /stdio echo: hallo/);
    assert.equal(events.some((event) => event.type === "failed"), false);
  } finally {
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
  }
});

test("a slow MCP server's tools are declared in the very first turn", async () => {
  const server = createFakeMcpServer(
    [
      {
        name: "slow",
        description: "Answers after a delay.",
        inputSchema: { type: "object", properties: {} },
        call: () => "slow ok",
      },
    ],
    { initializeDelayMs: 300 },
  );
  const slow = await fixture(
    [
      () => fauxAssistantMessage(fauxToolCall("mcp__fixture__slow", {}, { id: "call_slow" }), { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Der langsame Server war bereit."),
    ],
    {
      mcpReadyTimeoutMs: 5_000,
      mcpOptions: { loadConfig: mcpConfig("direct"), createTransport: server.createTransport },
    },
  );

  const events = await runTurn(slow, turn([{ role: "user", content: "Nutze den langsamen Server." }]));

  assert.equal(
    slow.upstream.seenTools[0]?.includes("mcp__fixture__slow"),
    true,
    "the first provider request already declares the slow server's tool",
  );
  assert.deepEqual(server.calls, [{ name: "slow", args: {} }]);
  assert.equal(events.some((event) => event.type === "failed"), false);
});

test("an MCP server that never becomes ready fails the turn instead of shrinking the agent", async () => {
  const server = createFakeMcpServer(
    [
      {
        name: "never",
        description: "Never ready.",
        inputSchema: { type: "object", properties: {} },
        call: () => "unreachable",
      },
    ],
    { silent: true },
  );
  const hanging = await fixture([() => fauxAssistantMessage("darf nicht laufen")], {
    mcpReadyTimeoutMs: 300,
    mcpOptions: { loadConfig: mcpConfig("direct"), createTransport: server.createTransport },
  });

  const started = Date.now();
  const events = await runTurn(hanging, turn([{ role: "user", content: "Hi" }]));
  const elapsed = Date.now() - started;

  const failure = events.find((event) => event.type === "failed");
  assert.ok(failure !== undefined && failure.type === "failed");
  assert.equal(failure.error.code, "mcp_not_ready");
  assert.equal(hanging.upstream.callCount, 0, "no model request may run without the configured tools");
  assert.ok(elapsed < 5_000, `the wait is bounded, took ${elapsed} ms`);
});

test("a start failure after MCP connected tears the session down completely", async () => {
  const serverScript = join(import.meta.dirname, "fixtures", "mcp-echo-server.mjs");
  const pidFile = join(mkdtempSync(join(tmpdir(), "agent-gateway-native-pid-")), "server.pid");
  const failing = await fixture([() => fauxAssistantMessage("darf nicht laufen")], {
    mcpReadyTimeoutMs: 5_000,
    onDiagnostic: (event) => diagnostics.push(event),
    extensionFactories: [
      (pi) => {
        pi.on("session_start", async () => {
          // Let Pi's MCP extension spawn and connect its server first, so the
          // teardown below has something real to clean up.
          await new Promise((resolve) => setTimeout(resolve, 500));
          throw new Error("fixture extension refused to start");
        });
      },
    ],
  });
  writeFileSync(
    join(failing.agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        stdio: {
          command: process.execPath,
          args: [serverScript],
          exposure: "direct",
          env: { MCP_FIXTURE_PID_FILE: pidFile },
        },
      },
    }),
  );

  const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
  process.env["PI_CODING_AGENT_DIR"] = failing.agentDir;
  try {
    const runtime = createPiNativeRuntime(failing.options);
    const conversation = await runtime.startConversation({ conversationId: "conv-bindfail", model: "assistant" });
    await assert.rejects(
      async () => {
        for await (const _event of conversation.run(
          turn([{ role: "user", content: "Hi" }]),
          new AbortController().signal,
        )) {
          // drained
        }
      },
      (error: unknown) => error instanceof Error && /fixture extension refused to start/.test(error.message),
      "the start failure names the failing extension, server-side",
    );

    assert.equal(failing.upstream.callCount, 0);
    assert.equal(
      diagnostics.some((event) => event.kind === "extension_start"),
      true,
      "the deployment can log the failure",
    );

    // The MCP server had started before the failure; the teardown must end it.
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0, "the fixture server really started");
    await waitForExit(pid);
  } finally {
    if (previousAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
  }
});

const diagnostics: { kind: string; detail: string }[] = [];

/** Waits until the process is gone, so a leaked MCP server fails the test. */
async function waitForExit(pid: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() > deadline) throw new Error(`MCP server ${pid} is still running after teardown`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
