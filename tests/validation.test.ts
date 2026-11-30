import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, postCompletion, ALPHA } from "./helpers.ts";

test("POST /v1/chat/completions rejects a transcript without messages", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  const result = await postCompletion(server.url, { model: "assistant", messages: [] });

  assert.equal(result.status, 400);
  assert.equal(result.body.error.type, "invalid_request_error");
  assert.equal(result.body.error.code, "invalid_request");
  assert.equal(result.body.error.param, "messages");
});

test("POST /v1/chat/completions rejects a field it does not implement", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: "hi" }],
    n: 2,
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, "unsupported_parameter");
  assert.equal(result.body.error.param, "n");
});

test("POST /v1/chat/completions rejects a model the credential cannot use", async (t) => {
  const server = await startGateway();
  t.after(() => server.close());

  // "reviewer" exists in the catalog but is not enabled for this principal.
  const forbiddenLooking = await postCompletion(
    server.url,
    { model: "reviewer", messages: [{ role: "user", content: "hi" }] },
    {},
    ALPHA.credential,
  );
  const unknown = await postCompletion(server.url, {
    model: "does-not-exist",
    messages: [{ role: "user", content: "hi" }],
  });

  // Both are indistinguishable on the wire: existence is not leaked.
  for (const result of [forbiddenLooking, unknown]) {
    assert.equal(result.status, 404);
    assert.equal(result.body.error.code, "model_not_found");
  }
});
