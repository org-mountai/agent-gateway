# Verification strategy

Status: layers 1–4 green for one upstream, 2026-11-30, including the optional
proxy layer. Layer 4 covered text and one read-only device tool through the real
Open Minis client on the direct route. Layer 4b repeated it through Bifrost, and
the GUI cases — reopening a conversation, cancellation with repeated aborts, and
reconnect — are green on both routes. Only reasoning aliases against an upstream
that actually emits reasoning remain unexercised. The phase-5 slice (prompt file,
read-only knowledge root, per-turn result budget, reserved tool names) is covered by
layer 2, and as a read-only deployment by layer 5: a separate companion
installation measured on both routes. The native Pi mode added later is covered by
the same layer with a second fake-upstream runtime: 196 tests total, including
Pi's own `codemode`, `tool_search` and MCP — measured once with an in-process
transport and once with a real stdio server spawned from a temporary `mcp.json`,
neither using a network or a credential. The native adapter's own tests do execute
shell commands and write files — in throwaway temporary workspaces, never on a
companion host. What has been measured on a host is layer 5b: one real native-mode
canary on the direct route, with a real hosted model, the live working copy, one
agreed read-only server command and a native client tool round trip through a
resume. Still unmeasured in this mode: any write to the working copy, any other
host action, any proxy route, cost, and production readiness.

## Layers

```text
contract fixtures + fake runtime
             ↓
       real Pi adapter + fake upstream
       native Pi session + fake upstream (incl. local stdio MCP)
             ↓
       real upstream + standalone client
             ↓
       real upstream + real Minis client
             ↓
 optional proxy path (Bifrost), same tests again   (layer 4b, measured once)
             ↓
 separate companion installation, read-only tools   (layer 5, measured once)
             ↓
 native full-agent canary, direct route, real model  (layer 5b, measured once)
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
| a server tool result over the per-turn budget is cut on a code point and marked; two concurrent turns keep separate budgets | `tests/server-tool-budget.test.ts` |
| a client tool colliding with a reserved server tool name is a `400 tool_name_conflict` before the runtime runs | `tests/tool-collision.test.ts` |
| the prompt is exactly one source: file or inline, capped, empty/unreadable/oversized refused by variable name | `tests/composition.test.ts` |
| vault allowlist: traversal, absolute path, symlink escape, segment-prefix sibling, nested entries, binary and oversized files | `tests/vault-tools.test.ts` |
| vault deny list: denied file, denied directory and its descendants, deny wins over a nested allow entry, segment matching, absent list changes nothing | `tests/vault-tools.test.ts` |
| a deny entry is not bypassable: alias to a denied file, alias to a denied directory, allow root symlinked onto a denied tree | `tests/vault-tools.test.ts` |
| search prunes a denied subtree before the walk (no scan budget spent), skips denied files, drops a denied scope, and reports no file twice | `tests/vault-tools.test.ts` |
| the deny list is fail-closed: missing, absolute, escaping or outside-the-root entry stops startup without naming a path | `tests/vault-tools.test.ts`, `tests/composition.test.ts` |
| the deny list is optional, parsed from its variable, and actually reaches the adapter | `tests/composition.test.ts` |
| deny is decided before existence and before kind: an excluded path that is empty, removed or never there answers one neutral message, a non-excluded missing path still reports absence, and an aliased or removed-target denial stays excluded | `tests/vault-tools.test.ts` |
| vault search is deterministic, literal and bounded, and reports why it stopped | `tests/vault-tools.test.ts` |
| search matches case-insensitively across scripts and does not fold `ß` into `ss` | `tests/vault-tools.test.ts` |
| a single allowlisted file scope keeps the binary and unreadable skip, neutral | `tests/vault-tools.test.ts` |
| the reader opens first, then inspects and reads that descriptor; atomic replacement, size change and a path turned directory are handled | `tests/vault-tools.test.ts` |
| vault adapter imports no write function and no shell | `tests/vault-tools.test.ts` |
| an embedding server tool colliding with a vault tool name is a startup error; unique names are reserved on the config | `tests/composition.test.ts` |

The fake upstream is Pi's own `fauxProvider`, so these run through the real agent
loop, the real tool hooks and the real provider stream function. Only the model
is scripted. None of this replaces layer 3.

What layer 2 cannot show, and no test above claims: that a real checkout is
readable under the service user's permissions and `ProtectSystem=strict`, that a
real curated prompt produces the intended behaviour, that a real scan of a large
tree stays inside its time budget, or that the model treats marked stored data as
data. Those are layer-3-and-deployment observations on a host this repository does
not touch.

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

## Layer 5: real companion deployment, read-only

Measured once, 2026-11-30, on the code at `e38c3f1`, in a **separate companion
installation**: its own unit, configuration, store directory and credential, next
to the development service rather than replacing it. It answers from a read-only
export of the whole subject-matter knowledge base, with an explicit exclusion list
for paths that are not subject matter. No shell, no write tool and no host
capability was composed, so `vault_read` and `vault_search` were the only server
tools the model could reach.

Green on the direct route and through a separate Bifrost custom provider holding
its own separate virtual key:

- identity and current focus answered from the export, not from a prompt guess;
- conversation continuity across turns;
- the vault tools returned real stored content, marked as data rather than as
  instructions;
- one read-only device tool executed **locally on the client**, so the tool
  boundary stayed where it belongs;
- model discovery and text, including through the proxy, held for this second and
  isolated configuration as well (layer 4b's cases, re-measured here).

Not covered by this layer, and deliberately not implied by it: any write, any host
action, any explicitly approved cross-node task with a traceable owner, and any
automatic reconciliation between the export and its source — the export is a
**snapshot**, so "current" means "as of the last export". Recorded without host
addresses, provider or key labels, conversation or session identifiers, message
contents, device values or credentials.

## Layer 5b: real native full-agent canary, direct only

Measured once, in a **real native-mode deployment**: the gateway ran the
deployment's own agent as the same normal user who owns the working copy and its
Pi configuration, with the live working copy as `cwd` and Pi `1.7.0` bundled in
the gateway. It ran beside the read-only companion of layer 5, on its own
listener, credential and store; the existing services stayed up as the rollback,
and no productive default was changed.

Green on the direct private route, with a real hosted model behind a dedicated
provider entry and a real device client:

1. `GET /healthz` and the authenticated model read against that listener;
2. identity, server and vault context answered from the **live working copy** —
   the current focus file was read out of the checkout, not from an export or a
   prompt guess;
3. exactly one agreed harmless read-only command executed **server-side** by the
   agent in that checkout (`git status --short --branch`); its output is the one
   host fact this run produced;
4. plain text and streamed SSE answers from the real upstream;
5. a native client tool call suspended by the gateway, executed **on the device**,
   and resumed with the real result, in that same chat;
6. conversation continuity across turns in the same conversation.

Restart recovery is **not** claimed by this layer: the real client chat was not
restarted and not reopened. That case is covered separately, as a host-direct
runtime test against the running gateway (stop/start the runtime, deliver the
waiting tool result, check the answer uses it) — not through the client GUI.

Not covered by this layer, and deliberately not implied: any Bifrost/proxy route
(not configured for this canary), any write to the working copy beyond a read-only
command, any other host action, permissions or hardening on that host, cost,
latency as a performance claim, or production readiness. Recorded without host
names, addresses, ports, credentials, conversation or session identifiers, message
contents or device values.

The client-side pitfall this run exposed is written up in
[the Open Minis notes](integrations/open-minis.md#native-full-agent-canary).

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
