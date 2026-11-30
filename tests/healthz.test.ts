import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, TEST_VERSION } from "./helpers.ts";

test("GET /healthz reports liveness without leaking configuration", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  const response = await fetch(`${server.url}/healthz`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);

  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body["status"], "ok");
  assert.equal(body["version"], TEST_VERSION);

  // Liveness only: no providers, principals, paths, sessions or credentials.
  assert.deepEqual(Object.keys(body).sort(), ["status", "version"]);
  const serialized = JSON.stringify(body).toLowerCase();
  for (const leak of ["/users/", "princip", "api_key", "apikey", "secret", "session"]) {
    assert.equal(serialized.includes(leak), false, `healthz must not expose "${leak}"`);
  }
});
