/**
 * Composition root for tests: every test drives the gateway through its public
 * HTTP interface, so the helper only starts a real server on an ephemeral port.
 */
import { createGateway, type Gateway } from "../src/server.ts";
import type { GatewayConfig } from "../src/config.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

export const TEST_VERSION = "0.0.0-test";

export const ALPHA = { id: "alpha-principal", credential: "credential-alpha", models: ["assistant"] };
export const BETA = { id: "beta-principal", credential: "credential-beta", models: ["assistant", "reviewer"] };

export function testConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    version: TEST_VERSION,
    principals: [ALPHA, BETA],
    models: [{ id: "assistant" }, { id: "reviewer" }],
    runtime: createFakeRuntime(),
    ...overrides,
  };
}

export interface TestGateway {
  url: string;
  gateway: Gateway;
  close(): Promise<void>;
}

export async function startGateway(overrides: Partial<GatewayConfig> = {}): Promise<TestGateway> {
  const gateway = createGateway(testConfig(overrides));
  const { url } = await gateway.listen({ host: "127.0.0.1", port: 0 });
  return { url, gateway, close: () => gateway.close() };
}

export function bearer(credential: string): Record<string, string> {
  return { authorization: `Bearer ${credential}` };
}

export interface PostResult {
  status: number;
  headers: Headers;
  body: any;
}

export async function postCompletion(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
  credential?: string,
): Promise<PostResult> {
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(credential === undefined ? bearer(ALPHA.credential) : bearer(credential)),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text.length === 0 ? null : JSON.parse(text),
  };
}

export interface SseEvent {
  data: string;
}

/** Minimal SSE reader: returns raw `data:` payloads in order. */
export async function readSse(response: Response): Promise<SseEvent[]> {
  assertEqual(response.body !== null, true, "SSE response has no body");
  const events: SseEvent[] = [];
  let buffer = "";
  const decoder = new TextDecoder();

  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const rawEvent = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = rawEvent
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).replace(/^ /, ""))
        .join("\n");
      if (data.length > 0) events.push({ data });
      boundary = buffer.indexOf("\n\n");
    }
  }
  return events;
}

function assertEqual(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) throw new Error(`${message} (expected ${String(expected)}, got ${String(actual)})`);
}
