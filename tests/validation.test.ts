import test from "node:test";
import assert from "node:assert/strict";
import { startGateway, postCompletion, ALPHA } from "./helpers.ts";
import { createFakeRuntime } from "../src/runtimes/fake.ts";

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

test("tool choices without a neutral meaning are rejected before any runtime starts", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const tools = [{ type: "function", function: { name: "device_time", parameters: { type: "object" } } }];
  for (const toolChoice of ["required", { type: "function", function: { name: "device_time" } }]) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      tools,
      tool_choice: toolChoice,
      messages: [{ role: "user", content: "hi" }],
    });

    assert.equal(result.status, 400, `tool_choice ${JSON.stringify(toolChoice)} is not supported`);
    assert.equal(result.body.error.code, "unsupported_parameter");
    assert.equal(result.body.error.param, "tool_choice");
  }

  // Rejected during parsing: the runtime is never asked, so nothing can be dropped silently.
  assert.equal(runtime.observations.runs.length, 0);

  // "auto" and "none" stay supported and still reach the runtime.
  for (const toolChoice of ["auto", "none"] as const) {
    const accepted = await postCompletion(server.url, {
      model: "assistant",
      tools,
      tool_choice: toolChoice,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(accepted.status, 200);
    assert.equal(runtime.observations.runs.at(-1)?.toolChoice, toolChoice);
  }
});

test("max_completion_tokens is accepted as an alias for max_tokens", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: "hi" }],
    max_completion_tokens: 48,
  });

  assert.equal(result.status, 200);
  assert.equal(runtime.observations.runs.at(-1)?.maxTokens, 48);
});

test("identical max_tokens and max_completion_tokens are accepted", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 48,
    max_completion_tokens: 48,
  });

  assert.equal(result.status, 200);
  assert.equal(runtime.observations.runs.at(-1)?.maxTokens, 48);
});

test("conflicting token limits are rejected before any runtime starts", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 48,
    max_completion_tokens: 64,
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.error.type, "invalid_request_error");
  assert.equal(result.body.error.code, "invalid_request");
  assert.equal(result.body.error.param, "max_completion_tokens");
  // Neither value may be picked silently, so the runtime is never asked.
  assert.equal(runtime.observations.runs.length, 0);
  assert.equal(runtime.observations.started.length, 0);
});

test("max_completion_tokens enforces the same bounds as max_tokens", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  for (const value of [0, -1, 1.5, "48", null]) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: value,
    });

    assert.equal(result.status, 400, `max_completion_tokens ${JSON.stringify(value)} is not a positive integer`);
    assert.equal(result.body.error.code, "invalid_request");
    assert.equal(result.body.error.param, "max_completion_tokens");
  }

  assert.equal(runtime.observations.runs.length, 0);
});

test("stream_options is only accepted with a streamed response", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  for (const stream of [undefined, false]) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      messages: [{ role: "user", content: "hi" }],
      ...(stream === undefined ? {} : { stream }),
      stream_options: { include_usage: true },
    });

    assert.equal(result.status, 400, `stream_options with stream=${String(stream)} must be refused`);
    assert.equal(result.body.error.type, "invalid_request_error");
    assert.equal(result.body.error.code, "invalid_request");
    assert.equal(result.body.error.param, "stream_options");
  }

  assert.equal(runtime.observations.runs.length, 0);
});

test("stream_options rejects anything but a boolean include_usage", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const notObjects = ["yes", true, [], null];
  for (const value of notObjects) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      stream_options: value,
    });

    assert.equal(result.status, 400, `stream_options ${JSON.stringify(value)} must be refused`);
    assert.equal(result.body.error.code, "invalid_request");
    assert.equal(result.body.error.param, "stream_options");
  }

  for (const value of ["true", 1, null]) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      stream_options: { include_usage: value },
    });

    assert.equal(result.status, 400, `include_usage ${JSON.stringify(value)} must be refused`);
    assert.equal(result.body.error.code, "invalid_request");
    assert.equal(result.body.error.param, "stream_options.include_usage");
  }

  assert.equal(runtime.observations.runs.length, 0);
});

test("an unknown field inside stream_options is refused, not ignored", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  const result = await postCompletion(server.url, {
    model: "assistant",
    stream: true,
    messages: [{ role: "user", content: "hi" }],
    stream_options: { include_usage: true, include_obfuscation: false },
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, "unsupported_parameter");
  assert.equal(result.body.error.param, "stream_options.include_obfuscation");
  assert.equal(runtime.observations.runs.length, 0);
});

/**
 * Open Minis sends `reasoning_effort` whenever its own thinking level is enabled,
 * on the OpenAI-compatible provider path it uses for this gateway. The field is a
 * client preference, not a policy: it is accepted, validated against Pi's thinking
 * levels and recorded on the runtime input, but this deployment maps nothing, so
 * the server-owned default stays authoritative.
 */
test("a client reasoning effort is accepted, validated and recorded on the runtime input", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: level,
    });

    assert.equal(result.status, 200, `"${level}" must be accepted: ${JSON.stringify(result.body)}`);
  }

  assert.deepEqual(
    runtime.observations.runs.map((run) => run.reasoningEffort),
    ["minimal", "low", "medium", "high", "xhigh", "max"],
  );
});

test("a reasoning effort outside the supported levels is refused, not ignored", async (t) => {
  const runtime = createFakeRuntime();
  const server = await startGateway({ runtime });
  t.after(() => server.close());

  // "off"/"none"/"auto" are absent by contract, not values: leaving the field out
  // is how this gateway says "no client preference".
  for (const value of ["off", "none", "auto", "ultra", "HIGH", "", " high", 3, true, null, ["high"], { level: "high" }]) {
    const result = await postCompletion(server.url, {
      model: "assistant",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: value,
    });

    assert.equal(result.status, 400, `reasoning_effort ${JSON.stringify(value)} must be refused`);
    assert.equal(result.body.error.type, "invalid_request_error");
    assert.equal(result.body.error.code, "invalid_request");
    assert.equal(result.body.error.param, "reasoning_effort");
  }

  assert.equal(runtime.observations.runs.length, 0);
});
