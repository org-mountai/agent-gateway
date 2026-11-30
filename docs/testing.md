# Verification strategy

Status: layers 1–4 green for one upstream, 2026-11-30, including the optional
proxy layer. Layer 4 covered text and one read-only device tool through the real
Open Minis client on the direct route. Layer 4b repeated it through Bifrost, and
the GUI cases — reopening a conversation, cancellation with repeated aborts, and
reconnect — are green on both routes. Only reasoning aliases against an upstream
that actually emits reasoning remain unexercised.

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
 optional proxy path (Bifrost), same tests again   (layer 4b, measured once)
```

A passing layer never substitutes for the next. In particular, a text-only
request does not verify function calling, and a direct Tailnet request does not
verify Bifrost streaming behavior — layer 4b verified that once, for one
unrecorded Bifrost build.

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
| text content parts concatenated in order for every role, non-text parts refused | `tests/validation.test.ts` |
| only the trailing tool-result block is validated; renamed historical ids stay history | `tests/tool-resume.test.ts`, `tests/pi-http.test.ts` |
| a prompt after a closed tool result abandons the pending call with no dangling call | `tests/tool-resume.test.ts`, `tests/pi-http.test.ts` |
| a suspended call resumes after a rebuilt gateway **without** a conversation header | `tests/pi-http.test.ts` |
| recovery never crosses principal or logical model; ambiguity and unknown ids refused | `tests/pi-http.test.ts` |
| an idempotent replay of a recovered turn does not run the recovery twice | `tests/pi-http.test.ts` |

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

Not covered by this layer *at the time*: cancellation, conversation continuity
after reopening the chat, offline behaviour and delta rendering in the client UI.
The first three were added later by the GUI acceptance recorded under layer 4b;
offline behaviour and delta rendering remain unmeasured. The recording rules in the
rehearsal section below still apply: no device payloads, message contents, session
identifiers, credentials or host addresses.

## Layer 4b: real client through the proxy

Measured once, 2026-11-30, with the same client and service as layer 4, over a
Bifrost custom OpenAI-base provider. The client held only a least-privilege
virtual key; Bifrost reached the gateway with its own service credential.

Covered and green: model discovery as the provider-qualified logical model,
non-streaming JSON, streamed text with one terminating `[DONE]` and usage, one
real device tool call whose result resumed the conversation **without** a
conversation header, reopening a conversation, cancellation (repeated aborts inside
one conversation) and reconnect. The abort and reopen cases were re-run after the
two defects they exposed were fixed — text content parts and recovery of a turn
across a client or gateway restart — and they pass with those fixes in place.
Bifrost's rebuilt response shape (`extra_fields` and friends) was harmless for this
client, a token-based rate limit returned a real `429`, and `reasoning_effort`
stayed inert as documented in the [API contract](api-contract.md#reasoning-effort).

Not covered: reasoning aliases against an upstream that emits reasoning;
`model_retrieve`; error mapping and retries through the proxy; cost. The Bifrost
version was not recorded, so these results belong to an unnamed build. Details:
[the Bifrost notes](integrations/bifrost.md).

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
proxy to hide an unmeasured incompatibility. The measured results, the
configuration, the per-setting checklist and the abort criterion live in
[the Bifrost notes](integrations/bifrost.md). Measured there: model discovery,
JSON, SSE with `[DONE]` and usage, tool-call ids, and the resume without a
conversation header. Still unmeasured on that path: reopening, cancellation,
reconnect, error mapping, retries, reasoning aliases and cost.

## Known client-specific regression to include

Open Minis' iOS Chat Completions parser has previously displayed duplicate
reasoning when a proxy emitted identical `reasoning_content` and `reasoning`
strings. The gateway should emit one deliberate representation and include a
fixture proving that streamed reasoning is not duplicated by aliases.
