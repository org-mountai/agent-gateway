import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, bearer, ALPHA, BETA } from "./helpers.ts";

test("GET /v1/models rejects a request without a credential", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/models`);

  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: { message: string; type: string } };
  assert.equal(body.error.type, "authentication_error");
  assert.equal(body.error.message.length > 0, true);
  assert.equal(JSON.stringify(body).includes("assistant"), false);
});

test("GET /v1/models rejects an unknown credential", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  const response = await fetch(`${server.url}/v1/models`, { headers: bearer("not-a-real-credential") });

  assert.equal(response.status, 401);
  const body = (await response.json()) as { error: { type: string } };
  assert.equal(body.error.type, "authentication_error");
});

test("GET /v1/models returns only the logical models enabled for the credential", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  const alpha = await fetch(`${server.url}/v1/models`, { headers: bearer(ALPHA.credential) });
  const beta = await fetch(`${server.url}/v1/models`, { headers: bearer(BETA.credential) });

  assert.equal(alpha.status, 200);
  assert.deepEqual(await alpha.json(), {
    object: "list",
    data: [{ id: "assistant", object: "model", created: 0, owned_by: "agent-gateway" }],
  });
  assert.deepEqual(await beta.json(), {
    object: "list",
    data: [
      { id: "assistant", object: "model", created: 0, owned_by: "agent-gateway" },
      { id: "reviewer", object: "model", created: 0, owned_by: "agent-gateway" },
    ],
  });
});
