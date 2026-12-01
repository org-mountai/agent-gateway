#!/usr/bin/env node
/**
 * A minimal MCP stdio server for the adapter tests.
 *
 * Newline-delimited JSON-RPC on stdin/stdout, one tool (`echo`), no network, no
 * filesystem writes, no credentials. It exits when stdin closes, so a disposed
 * session does not leave a process behind.
 */
// Lets a test prove that the process is gone after the session is torn down.
const pidFile = process.env.MCP_FIXTURE_PID_FILE;
if (pidFile) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(pidFile, String(process.pid));
}

const tools = [
  {
    name: "echo",
    description: "Echo the given text.",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) return;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length === 0) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      continue;
    }
    if (request.method === undefined || request.id === undefined) continue;
    if (request.method === "initialize") {
      send({
        id: request.id,
        result: {
          protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "stdio-echo", version: "1.0.0" },
        },
      });
    } else if (request.method === "tools/list") {
      send({ id: request.id, result: { tools } });
    } else if (request.method === "tools/call") {
      const text = String(request.params?.arguments?.text ?? "");
      send({
        id: request.id,
        result: { content: [{ type: "text", text: `stdio echo: ${text}` }], isError: false },
      });
    } else if (request.method === "ping") {
      send({ id: request.id, result: {} });
    } else {
      send({ id: request.id, error: { code: -32601, message: `unsupported method ${request.method}` } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
