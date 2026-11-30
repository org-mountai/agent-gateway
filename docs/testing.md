# Verification strategy

Status: layers 1–4 green for one upstream on the direct Tailnet path,
2026-11-30. Layer 4 covered text and one read-only device tool through the real
Open Minis client; the proxy path (Bifrost) has not been run.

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

## Implemented evidence

| Case | Where |
|---|---|
| suspend one client tool, resume by id | `tests/pi-adapter.test.ts`, `tests/pi-http.test.ts` |
| two client calls in one turn, both results resumed | `tests/pi-adapter.test.ts` |
| abandoned pending call leaves no unanswered tool call | `tests/pi-adapter.test.ts` |
| native session survives a gateway and runtime restart (pending id plus `thoughtSignature`) | `tests/pi-http.test.ts` |
| delta request without resent history | `tests/pi-adapter.test.ts` |
| resent history is never imported twice | `tests/pi-adapter.test.ts` |
| aborted turn writes nothing, retry lands once | `tests/pi-adapter.test.ts` |
| compaction at turn start, checkpoint survives restart | `tests/pi-adapter.test.ts` |
| step budget caps provider requests | `tests/pi-adapter.test.ts` |
| tool choice without a neutral meaning is refused before the runtime | `tests/validation.test.ts`, `tests/pi-http.test.ts` |
| provider composition is explicit and performs no network call | `tests/pi-provider.test.ts` |

The fake upstream is Pi's own `fauxProvider`, so these run through the real agent
loop, the real tool hooks and the real provider stream function. Only the model
is scripted. None of this replaces layer 3.

## Layer 3: real upstream, no external effects

Run on loopback only, with a fresh session store under `/tmp`, a gateway
credential generated per process and kept in the shell, and the upstream key
passed as `PI_API_KEY` from the environment (never echoed, logged or stored). The
server-owned system prompt asks for very short answers and delegates local time
questions to the client-side tool.

Sequence:

1. `GET /healthz` and `GET /v1/models`;
2. non-streaming text with a small `max_tokens`;
3. streamed text, recording frame count, delta count and time to first delta;
4. one client tool call (`device_time`) suspended by the gateway;
5. **stop the gateway, restart it with the same `storeDir` and a new gateway
   credential**, then deliver the tool result for the old conversation id and
   check that the answer uses the fixed value and does not repeat the call;
6. two turns of ordinary history in one conversation;
7. cancellation after the first streamed delta, then a normal request;
8. idempotent replay of an identical body, and a conflicting reuse (must be
   `409`);
9. an unknown model id (must be `404`, no provider request).

Record status codes, `finish_reason`, usage numbers, latencies, tool-call name and
id length, and whether the fixed tool value came back. Do not record the
credential, the upstream key or the raw provider payload. Latency from a single
run is an observation, not a performance claim, and cost stays unknown while the
model descriptor carries no prices.

Evidence from the 2026-11-30 run, the fixed-value resume and the two defects it
found, is summarised in
[implementation notes](implementation-notes.md#phase-3-one-real-upstream-no-external-effects).

## Layer 4: real client, direct Tailnet path

Measured 2026-11-30 with the Open Minis client against the development service
described in [the deployment runbook](deployment.md), over a private Tailnet
address. Nothing was faked at the client end and no external effect was produced.

Covered:

1. `GET /healthz` green on the bound private address, and authenticated requests
   from the real client succeeding;
2. one plain text chat answered through the real model;
3. one read-only device tool round trip: the client ran the query **on the
   device**, returned the result, and the model answered from that value while
   stating the execution happened client-side — the gateway never ran it;
4. the client's real request shape, which is what exposed the three compatibility
   defects now fixed (token-limit field name, `stream_options`, tool results with
   no conversation header).

Not covered by this layer: cancellation, conversation continuity after reopening
the chat, offline behaviour, delta rendering in the client UI, and the Bifrost
route. The recording rules in the rehearsal section below still apply: no device
payloads, message contents, session identifiers, credentials or host addresses.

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
proxy to hide an unmeasured incompatibility. The prepared sequence, the
per-setting checklist and the abort criterion live in
[the Bifrost notes](integrations/bifrost.md); Bifrost has still not been run.

## Known client-specific regression to include

Open Minis' iOS Chat Completions parser has previously displayed duplicate
reasoning when a proxy emitted identical `reasoning_content` and `reasoning`
strings. The gateway should emit one deliberate representation and include a
fixture proving that streamed reasoning is not duplicated by aliases.
