/**
 * A deterministic MCP server, in process.
 *
 * The adapter loads Pi's real MCP extension; this fixture replaces only the
 * transport, so the extension's configuration, exposure handling, tool
 * registration and call path are the ones a deployment uses. No subprocess, no
 * network, no credentials.
 */
import type { McpTransportFactory } from "@earendil-works/pi-coding-agent";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcListener {
  (message: unknown): void;
}

export interface FakeMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Called with the arguments the model passed. Returns the text result. */
  call(args: Record<string, unknown>): string;
}

export interface FakeMcpServer {
  /** One transport factory per connection, as the MCP extension asks for one per session. */
  createTransport: McpTransportFactory;
  /** Every `tools/call` the model caused, in order. */
  readonly calls: { name: string; args: Record<string, unknown> }[];
  /** Every transport that was opened, so a test can assert the lifecycle. */
  readonly connections: number;
}

export interface FakeMcpServerOptions {
  /** Delay the handshake answer, so readiness has to be waited for. */
  initializeDelayMs?: number;
  /** Answer nothing at all: a server that never becomes ready. */
  silent?: boolean;
}

export function createFakeMcpServer(tools: FakeMcpTool[], options: FakeMcpServerOptions = {}): FakeMcpServer {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let connections = 0;

  const createTransport: McpTransportFactory = () => {
    connections += 1;
    const messageListeners = new Set<JsonRpcListener>();
    const closeListeners = new Set<() => void>();
    let closed = false;

    const emit = (message: unknown): void => {
      for (const listener of messageListeners) listener(message);
    };

    return {
      async start(): Promise<void> {},
      async send(message: unknown): Promise<void> {
        const request = message as JsonRpcRequest;
        // Notifications (no id) and replies to server-initiated requests need no answer.
        if (request.method === undefined || request.id === undefined) return;
        const id = request.id;

        if (options.silent) return;
        const delay = request.method === "initialize" ? (options.initializeDelayMs ?? 0) : 0;
        setTimeout(() => {
          if (closed) return;
          if (request.method === "initialize") {
            const requested = (request.params?.["protocolVersion"] as string | undefined) ?? "2025-06-18";
            emit({
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: requested,
                capabilities: { tools: {} },
                serverInfo: { name: "fixture", version: "1.0.0" },
                instructions: "A deterministic fixture server.",
              },
            });
            return;
          }
          if (request.method === "tools/list") {
            emit({
              jsonrpc: "2.0",
              id,
              result: {
                tools: tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                })),
              },
            });
            return;
          }
          if (request.method === "tools/call") {
            const name = String(request.params?.["name"] ?? "");
            const args = (request.params?.["arguments"] as Record<string, unknown> | undefined) ?? {};
            const tool = tools.find((candidate) => candidate.name === name);
            if (tool === undefined) {
              emit({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${name}` } });
              return;
            }
            calls.push({ name, args });
            emit({
              jsonrpc: "2.0",
              id,
              result: { content: [{ type: "text", text: tool.call(args) }], isError: false },
            });
            return;
          }
          if (request.method === "ping") {
            emit({ jsonrpc: "2.0", id, result: {} });
            return;
          }
          emit({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported method ${request.method}` } });
        }, delay);
      },
      async close(): Promise<void> {
        if (closed) return;
        closed = true;
        for (const listener of closeListeners) listener();
      },
      onMessage(listener: JsonRpcListener): () => void {
        messageListeners.add(listener);
        return () => messageListeners.delete(listener);
      },
      onError(): () => void {
        return () => {};
      },
      onClose(listener: () => void): () => void {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    } as unknown as ReturnType<McpTransportFactory>;
  };

  return {
    createTransport,
    calls,
    get connections() {
      return connections;
    },
  };
}
