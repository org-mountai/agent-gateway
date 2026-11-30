# Verification strategy

Status: planned, 2026-11-30

## Layers

```text
contract fixtures + fake runtime
             ↓
       real Pi adapter + fake upstream
             ↓
       real upstream + standalone client
             ↓
       real upstream + real Minis client
             ↓
 optional proxy path (Bifrost), same tests again
```

A passing layer never substitutes for the next. In particular, a text-only
request does not verify function calling and a direct Tailnet request does not
verify Bifrost streaming behavior.

## Golden protocol cases

Store sanitized request/response fixtures for:

1. short text, Unicode and streamed deltas;
2. single function call with empty and non-empty arguments;
3. tool result resume and final response;
4. multiple calls, or an explicit tested rejection if unsupported initially;
5. server-only tool execution;
6. client disconnect while reasoning and while calling a tool;
7. repeated idempotency key with same/different bodies;
8. expired/unknown conversation and mismatched tool result;
9. upstream timeout, rate limit, context overflow and malformed SSE;
10. restricted model catalog and authorization failure.

Assertions cover both the wire response and the invariant that a client tool
never runs on the server.

## Real-client safety rehearsal

The first Open Minis test must not send messages, create calendar entries,
change reminders or modify productive data. Choose one existing read-only or
constant-returning capability after reviewing its actual behavior.

Record only non-sensitive evidence:

- client conversation ID and selected logical model;
- request IDs and timestamps;
- tool name and success/failure, not private tool payloads;
- screenshots or UI observation only with explicit approval;
- latency and provider usage;
- exact route (direct Tailnet or Bifrost).

Do not store a gateway credential in a fixture, transcript, issue or commit.

## Network-path acceptance

For both direct and Bifrost paths, compare:

- model discovery;
- non-streaming JSON shape;
- SSE event order and final event;
- tool-call IDs, function names and argument assembly;
- reasoning fields without duplicated aliases;
- disconnect propagation;
- upstream error mapping.

If Bifrost changes semantics, prefer its documented custom OpenAI provider
configuration or use the direct private route. Do not add a second translation
proxy to hide an unmeasured incompatibility.

## Known client-specific regression to include

Open Minis' iOS Chat Completions parser has previously displayed duplicate
reasoning when a proxy emitted identical `reasoning_content` and `reasoning`
strings. The gateway should emit one deliberate representation and include a
fixture proving that streamed reasoning is not duplicated by aliases.
