# Phase 1 implementation notes

Status: phase 1 implemented, 2026-11-30. Protocol harness only — no model, no
provider, no Pi adapter.

## Toolchain, pinned

| Component | Version | Why |
|---|---|---|
| Node.js | `24.21.0` (baseline `>=24.0.0`) | runs `.ts` files through native type stripping, so no build step and no bundler |
| TypeScript | `7.0.2` (dev, exact) | type check only (`tsc --noEmit`), never emitted |
| @types/node | `26.6.11` (dev, exact) | Node API types |
| test runner | `node:test` (built in) | no test framework dependency |
| runtime dependencies | **none** | the core talks HTTP, crypto and timers only |

`node --test` discovers every `tests/*.test.ts` file without a pattern
(verified; the same tests run with and without the glob).

Environment finding, not a project decision: on this machine `npx tsc` resolves
to a broken mise shim (`mise/installs/npm-typescript`). `npm run typecheck` calls
`node ./node_modules/typescript/bin/tsc` directly and works. Nothing outside this
repository was modified.

## Layout

```text
src/
  main.ts             phase-1 entrypoint, env configuration, fake runtime
  server.ts           HTTP routing, auth, request lifecycle, JSON/SSE dispatch
  config.ts           composition-root configuration types
  auth.ts             bearer authentication, principal derivation
  errors.ts           OpenAI-style error bodies, no internal detail
  limits.ts           enforced caps (body, messages, tools, time)
  http.ts             JSON body reading (size capped), response helpers
  idempotency.ts      recorded responses keyed by principal + Idempotency-Key
  conversations.ts    in-memory conversation registry, conversation keys
  runtime.ts          AgentRuntime / RuntimeConversation / RuntimeEvent
  chat/
    request.ts        allowlist validation of Chat Completions requests
    turn.ts           turn execution, tool-ownership invariants, collection
    pending.ts        validation of client tool results
    json.ts           chat.completion encoding
    sse.ts            chat.completion.chunk encoding, recording and replay
  runtimes/fake.ts    deterministic runtime, the executable protocol spec
client/reference-client.ts   standalone client with tool loop, record, replay
tests/                 contract tests at the HTTP seam
```

## Test seams

Only public behavior is tested: the real HTTP server on an ephemeral port, its
SSE output, the standalone reference client, and what the fake runtime observed
being asked to do. No private function is called from a test.

`tests/validation.test.ts` was written *after* the request parser existed and was
green on its first run. It is regression protection, not a red→green cycle.

## Deliberate decisions

1. **One `AgentRuntime` instance per gateway.** The adapter owns per-conversation
   sessions; the core only asks for a conversation by key.
2. **Conversation key := `principal:model:clientConversationId`,** each part
   percent-encoded. Two principals reusing one client id, or one client id used
   with two logical models, are separate conversations. Config ids that contain
   `:` are rejected at startup so a key can never become ambiguous.
3. **Auth is the only identity source.** Bearer credential, compared in constant
   time over SHA-256 digests. Headers never claim a principal. An unavailable
   model and an unknown model are both `404 model_not_found`; existence is not
   leaked.
4. **Strict field allowlist.** Unknown request fields (`n`, `logprobs`, …) and
   content parts (images/audio) are rejected with `unsupported_parameter` instead
   of being silently ignored.
5. **Errors are classes, not text.** `authentication_error`,
   `invalid_request_error`, `not_found_error`, `conflict_error`,
   `rate_limit_error`, `server_error`, each with a stable `code`. Stack traces,
   prompts and provider payloads never reach a client.
6. **Client tools are never executed on the server.** The turn runner fails the
   request with `502 tool_ownership_violation` if a runtime reports running a
   tool the client owns, and `502 unknown_tool_call` if it calls a tool the
   client did not offer.
7. **Pending client tool calls are tracked per conversation.** Results must match
   exactly, appear once each, and close the transcript; otherwise `409
   tool_result_mismatch`. A request without tool results is a deliberate branch
   change and abandons the pending call.
8. **Idempotency records the response.** Same key + same body (canonicalized,
   key-order independent): the recorded JSON body or the recorded SSE frames are
   replayed, and the runtime is not asked again. Same key + different body:
   `409 idempotency_conflict`. Duplicate while the first turn is still running:
   `409 request_in_progress`. A failed turn releases its key.
9. **Cancellation is real.** A client disconnect or the request time budget
   aborts the runtime. A stream that does not reach a terminal event reports
   `runtime_incomplete` or `request_timeout` in-band and then ends; it never looks
   like a successful turn. Cancellation records no pending tool call, so a client
   cannot "answer" a call it never received.
10. **One turn at a time per conversation.** The conversation key is claimed
    synchronously for the duration of a turn; a second concurrent prompt for the
    same conversation is rejected with `409 conversation_busy` instead of being
    queued, because that request was built from a transcript that does not
    already contain the first turn's result. Different principals or models share
    no key and never block each other. The lease is released when the turn ends,
    including on cancellation and timeout.
11. **State is in memory.** A restart loses conversations, leases and idempotency
    records. This is phase 1, not a durable service.

## Wire deviations from OpenAI, on purpose

- `usage` travels on the terminating chunk instead of a separate usage chunk; the
  `stream_options` request field is rejected.
- A streamed client tool call is emitted as one complete `delta.tool_calls` entry
  per call. The runtime reports complete calls, so the gateway does not invent
  fragment boundaries. Argument assembly is still the client's job and is
  exercised by the reference client.
- Reasoning is emitted only as `reasoning_content` (SSE delta and message field).
  `reasoning` and `reasoning_details` are never emitted, because some clients
  render duplicates.
- `max_tokens`, `temperature`, `tool_choice`, `metadata`, `user` are validated and
  then not forwarded: phase 1 has no model to forward them to.

## Not implemented (phase 1 boundary)

- No Pi adapter, no provider, no API key, no real model.
- No server tools and no tool-execution policy.
- No persistence, no multi-process coordination, no rate limiting.
- No Responses API, no Anthropic or Gemini protocol, no image/audio input.
- No Minis configuration and no changes to any client's defaults.

## Running it

```sh
npm test                # 30 contract tests, node:test
npm run typecheck       # tsc --noEmit, strict, erasable syntax only

AGENT_GATEWAY_TOKEN=<credential> npm start
```

The server prints one operational line and serves the fake runtime. With it
running:

```sh
AGENT_GATEWAY_TOKEN=<credential> npm run client -- \
  --url http://127.0.0.1:8787 --model assistant \
  --tool device_time --message "tool:device_time {}" \
  --record /tmp/transcript.json

npm run client -- --replay /tmp/transcript.json
```

`AGENT_GATEWAY_TOKEN` is the only way a credential enters the reference client;
it is never written to a transcript.

## Fake runtime script

Deterministic, a pure function of the last message:

| Last message | Behavior |
|---|---|
| `user` starting with `tool:<name> <json>` | emits one client tool call, executes nothing |
| `user` starting with `think:<text>` | emits reasoning `Denke nach.`, then answers `<text>` |
| `tool` | answers `Tool result received: <content>` |
| anything else | echoes the last user text |

Usage is one token per four characters. `chunkDelayMs` adds latency between
deltas, which is where cancellation tests land.
