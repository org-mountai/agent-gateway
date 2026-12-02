# Implementation notes

Status: phase 1 protocol harness, phase 2 Pi adapter and a phase 3 real-model run
in a controlled local environment complete, 2026-11-30. The default `npm start`
still serves the deterministic fake runtime; a real provider is an explicit
deployment composition. Exactly one upstream has been contacted so far, for text
and one client-side tool round trip with no external effects. Phase 5 has its first
code slice (prompt file, read-only knowledge root, per-turn result budget, reserved
tool names) — code and temp-directory tests only, no deployment run.

## Toolchain, pinned

| Component | Version | Why |
|---|---|---|
| Node.js | `24.21.0` (baseline `>=24.0.0`) | runs `.ts` files through native type stripping, so no build step and no bundler |
| TypeScript | `7.0.2` (dev, exact) | type check only (`tsc --noEmit`), never emitted |
| @types/node | `26.6.11` (dev, exact) | Node API types |
| test runner | `node:test` (built in) | no test framework dependency |
| runtime dependencies | **none for the phase-1 core** | the core and the standalone harness talk HTTP, crypto and timers only |
| Pi SDK (phase 2 adapter only) | `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core`, both `1.7.0` exact | see *Pi adapter spike* below |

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
  composition.ts      fake/pi selection, prompt source, vault wiring, unique tool names
  server.ts           HTTP routing, auth, request lifecycle, JSON/SSE dispatch
  config.ts           composition-root configuration types (incl. reserved server tool names)
  bytes.ts            UTF-8 byte counting, code-point-safe truncation
  adapters/vault.ts   read-only knowledge root, allowlist + deny list by real path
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
  runtimes/pi.ts      phase-2 Pi adapter, one low-level Agent per turn
  runtimes/pi-provider.ts   explicit composition for a real OpenAI-chat endpoint
  runtimes/pi-native.ts     native AgentSession adapter, one session per turn
  runtimes/pi-mapping.ts    transcript and usage mapping shared by both Pi adapters
  runtimes/pi-session-store.ts   native session files and routing metadata, shared
  runtimes/pi-events.ts     callback-to-async-iterable queue, shared
client/reference-client.ts   standalone client with tool loop, record, replay
tests/                 contract tests at the HTTP seam
tests/pi-upstream.ts   fake upstream model on Pi's official faux provider
tests/pi-adapter.test.ts     Pi adapter contract: suspend, forward, resume by id
tests/pi-native.test.ts      native session: discovery, tools, delegation, resume
tests/pi-native-http.test.ts native mode over HTTP: text, streaming, tools, recovery
tests/pi-native-extensions.test.ts  codemode, tool_search, MCP (in-process and stdio)
tests/pi-native-reload.test.ts      per-turn discovery, resume prompt, sampling, compaction
tests/mcp-fixture.ts         in-process MCP server for the extension tests
tests/fixtures/mcp-echo-server.mjs  the stdio server the discovery test spawns
```

## Pi adapter (phase 2)

`src/runtimes/pi.ts` is an additive second runtime. It does not change
`AgentRuntime` semantics, the wire encoding or any phase-1 test; the only core
addition is the optional `RuntimeConversation.pendingToolCalls()` capability.

Dependencies, pinned exactly:

| Package | Version | Why |
|---|---|---|
| `@earendil-works/pi-agent-core` | `1.7.0` | the low-level `Agent`, its tool hooks and the turn loop |
| `@earendil-works/pi-ai` | `1.7.0` | Pi message types, `Models`, and the official `fauxProvider()` for the fake upstream |
| `@earendil-works/pi-coding-agent` | `1.7.0` | `SessionManager` (native session files), `convertToLlm`, and the exported compaction primitives |

`AgentSession` is deliberately **not** used by that adapter: it owns prompt,
skill and tool discovery, which phase 2 wanted to keep out of the loop. The
adapter uses the low-level `Agent` plus `SessionManager` instead.

An earlier note here claimed `AgentSession` could not be driven by a fake
upstream because `ModelRuntime` offers no provider injection. That was wrong:
`ModelRuntime.registerNativeProvider(piAi.fauxProvider().provider)` serves
`createAgentSession` exactly like the direct `streamFn` injection serves a
hand-built `Agent`, with no credential and no network. `runtimes/pi-native.ts`
is the measured result.

### Native session per conversation

`storeDir` is a deployment-supplied private directory. Each conversation key
gets `conversations/<sha256(key)>/` with `sessions/` (Pi JSONL) and
`conversation.json` (routing metadata only):

```json
{ "version": 1, "sessionFile": "…jsonl", "pendingToolCalls": [ { "id", "name", "arguments", "assistantEntryId" } ] }
```

What lands in the JSONL: each user turn once, each assistant message once
(verbatim, including provider replay metadata), the suspend placeholder tool
result once, and the client's real tool results once after branching. The system
prompt is never stored — it is rebuilt from the deployment option for every run.
Client `system`/`developer` content is folded into the delivered user turn and
never becomes a stored system message.

Turn selection from the client request:

- no native session: import the history prefix, then run the new suffix;
- session plus pending calls and trailing tool results: `branch` back to the
  assistant entry and append the client's real results (`isError: false`), which
  replaces the placeholder outside the active branch;
- session plus new input: append only the suffix after the last assistant/tool
  message. The request may be a delta containing just the new user message, or
  the full history; either way old turns are never re-imported. Several new
  user/context messages in one request are all processed;
- session plus new input while a call is pending: a deliberate branch change. The
  native session is reset and rebuilt from what the client sent; no silent merge.

Server tools, sampling options, the step budget and the ownership invariants are
unchanged by the persistence path.

### Compaction

`compaction: { enabled, reserveTokens, keepRecentTokens }` is an explicit
deployment option; defaults come from Pi's `DEFAULT_COMPACTION_SETTINGS`, never
from Pi settings files. The adapter compacts only at the start of a turn and only
when no client call is pending, so a cut point can never separate a call from the
result it waits for.

At that point it estimates the projected context (`estimateTokens`), asks
`shouldCompact` against the model's context window, picks the cut with
`findCutPoint`, builds the preparation from `sessionEntryToContextMessages`, and
calls Pi's exported `compact()` with the same stream function. The result is
appended with `appendCompaction`. `convertToLlm` from `pi-coding-agent` is what
turns the checkpoint into a model message.

`prepareCompaction` is not exported by the package, so the cut-point and
turn-prefix selection here is adapter glue around exported primitives; the
summarization prompt, retry and checkpoint format are Pi's. A failing
summarization is not fatal: the turn continues with the uncompacted context.

### Persistence boundaries

- Writes happen only for a successful turn. A failed or aborted turn leaves no
  trace, so a client retry cannot duplicate it.
- The crash order is: native session append, then sidecar rename. A crash between
  them is handled by an idempotence check (results already on the active branch
  are not appended again). There is **no** exactly-once guarantee: a crash after
  the provider answered and before persistence loses that turn, and a crash after
  persistence but before the response reaches the client makes a naive retry
  repeat it. Clients that need strict replay use `Idempotency-Key`.
- The conversation lock is in-process only. Two gateway processes serving the same
  conversation key are unsupported and would corrupt the native session.
- Retention and deletion of `storeDir` are deployment duties; the gateway makes
  no retention claim.

The null-dependency statement above describes the phase-1 core and the
standalone harness. After the adapter is installed the repository as a whole has
those three runtime dependencies; a deployment that only runs the protocol
harness can still run without them.

How the adapter addresses the difficult boundary:

- One low-level `Agent` per turn on top of a native Pi session per conversation
  (see above). Provider-owned replay metadata and the pending tool-call id
  survive a real gateway/runtime restart; the wire contract is unchanged.
- Client tools are registered so the model sees their schemas, and
  `beforeToolCall` blocks them with `terminate`. Pi then ends the run after the
  tool batch instead of executing anything or asking the provider again.
- Only client-owned tool calls are emitted, once per tool-call id. A server tool
  that ran, or an unknown name that Pi repaired, never appears as a client call.
- A later request that carries the matching result continues the same Pi
  conversation. Two calls in one assistant message resume with both results; the
  adapter only claims parallel calls because that round trip is tested.
- A prompt without the pending result is a deliberate branch change: the
  transcript is rebuilt from what the client sent, so no unanswered tool call
  reaches the model.
- `system`/`developer` content from the client is context data, not authority.
  It is folded into the client's first user turn inside one
  `<client_context source="client">` block, so exactly one system message — the
  server-owned policy — reaches the model.
- `maxSteps` (default **8**) bounds provider requests per turn. Pi repairs
  invalid tool arguments itself and asks the provider again, so the budget counts
  every request, not just client-visible turns. Exceeding it fails the turn with
  `step_budget_exceeded`; it never looks like a completed answer.
- `max_completion_tokens` is accepted as the current name of `max_tokens` and
  normalized by the HTTP parser onto the single `RuntimeInput.maxTokens` field,
  so the runtime and the provider see one cap and never learn which name arrived.
  Validation is shared: a positive integer, otherwise `400 invalid_request` with
  the offending field as `param`. Sending both names with different values is
  refused (`400 invalid_request`, param `max_completion_tokens`) instead of
  silently preferring one; equal values are accepted. Open Minis sends
  `max_completion_tokens`, which is why the alias exists.
- `max_tokens`, `temperature` and `tool_choice` travel from the request through
  `RuntimeInput` into Pi's `SimpleStreamOptions` by wrapping the stream function
  (Pi's `Agent` does not forward sampling options itself). Unset values stay
  unset; nothing is invented. Pi 1.7.0 models only `auto` and `none` as neutral
  tool selection, so `required` or a named tool is refused by the HTTP parser
  with `400 unsupported_parameter` (param `tool_choice`) before any runtime
  starts. The adapter additionally fails with `unsupported_tool_choice` if such a
  value ever reaches it directly.
- A client disconnect aborts the Pi run (the faux upstream and a real provider
  both see the signal). The turn ends as `request_aborted`, never as a
  completed answer, and the conversation lease is released.
- Server tools are an explicit `serverTools` option on the adapter: name,
  description, JSON Schema and a server-side `execute`. They are reported with
  `server_tool.started`/`server_tool.finished`, produce no OpenAI `tool_call` on
  the wire, and their result continues the turn. Nothing is discovered from the
  filesystem or a vault. A client tool with the same name is rejected per
  request instead of guessing an owner.

Known boundaries this slice does not claim:

- Pi validates tool arguments against the client's JSON Schema before the hook
  runs. Invalid arguments (or an unknown tool name) become a Pi-side error tool
  result and one extra provider request; the client never sees that call. The
  step budget bounds the loop; a real client still needs a sane limit.
- Pi's blocked call leaves a placeholder tool result with `isError: true`. On
  resume the adapter branches back to the assistant entry and appends the client's
  real result, so the active branch has no `isError` legacy and the placeholder
  only remains on an abandoned branch. `context_edit` is not used because it
  cannot change `isError`. Provider replay metadata is only preserved for turns
  that live in the native session; on a deliberate branch reset the history is
  rebuilt from the client transcript and that metadata is gone.
- Compaction depends on the adapter's token estimate, not on a provider-reported
  usage number; a very large single message can therefore compact earlier or
  later than a provider would.
- The native session is keyed by the gateway conversation key. A client that
  omits `X-Agent-Conversation-Id` starts a different conversation per derived
  key and therefore cannot use native continuity.

## Phase 3: one real upstream, no external effects

Executed once, locally, on 2026-11-30 against DeepSeek's direct
OpenAI-compatible endpoint (`https://api.deepseek.com`, model id
`deepseek-chat`) on `127.0.0.1`. The runtime was composed with
`AGENT_GATEWAY_RUNTIME=pi` and a fresh `storeDir` under `/tmp`; the gateway
credential was generated per process and never written anywhere, and the upstream
key came from the environment as `PI_API_KEY` and was never logged, echoed or
stored. No server tool was offered, no other provider and no client or system
configuration was touched.

Proven in that run:

- non-streaming text: `200`, `finish_reason=stop`, ~1.1 s, usage reported;
- streamed text: 6 content deltas in 9 frames, first delta ~0.95 s, ~1.2 s total;
- one client-owned `device_time` call suspended with
  `finish_reason=tool_calls`, a 32-character call id, `{}` arguments and no
  invented assistant text;
- **restart:** the gateway process was stopped and restarted with the same
  `storeDir` and a new gateway credential; the pending result for the old
  conversation id produced the fixed test time
  (`"Es ist 10:00 Uhr (Europe/Berlin)."`) without repeating the call. This is the
  persistence case phase 2 could only show against the faux upstream;
- ordinary history across two turns in one conversation (the model recalled a
  number from the previous turn);
- client cancellation after the first delta left the conversation usable;
- an idempotent replay returned the recorded payload in 3 ms, and the same key
  with a different body got `409 idempotency_conflict`;
- an unknown model was refused locally with `404 model_not_found`, without a
  provider request.

The latency numbers are a single observation on one machine, not a benchmark.
Cost is **not configured**: the model descriptor sets every price to zero and this
repository has no price table, so usage is observable and money is unknown.

Two findings from that run were fixed, not merely documented:

1. **SSE usage.** `writeSseStream` held the `usage` event back "for the
   terminating chunk" but then sent that chunk without it, so streamed responses
   never reported usage. The event is now carried to the terminating chunk. A
   contract test asserts it appears there and on no other chunk, and the
   idempotent-replay test asserts the recorded frames still carry it.
2. **Usage mapping.** Pi's `usage.input` is the *uncached* prompt share: its
   parsers subtract both cache reads and cache writes from the provider's
   `prompt_tokens`. Passing `input` straight through as `prompt_tokens`
   under-reported the prompt and made `prompt_tokens + completion_tokens`
   disagree with `total_tokens` whenever a provider reported cache hits.
   `toGatewayUsage` now publishes `prompt_tokens = input + cacheRead +
   cacheWrite` and `total_tokens = prompt_tokens + completion_tokens`, and the
   adapter accumulates the four Pi counters over every provider request in one
   turn instead of summing Pi's own `totalTokens`. The real run shows the effect:
   the resumed turn now reports `prompt 377 / completion 13 / total 390` where the
   old mapping reported `prompt 249 / total 390`.

Measured behavior of that one endpoint, recorded because it is the only upstream
contacted so far: it accepts a resumed transcript containing an assistant message
with `tool_calls` plus the matching `tool` message, reports
`prompt_cache_hit_tokens` (hence the cache split above), and answered every
request of the run without a retry.

## Phase 5, first slice: prompt file and read-only knowledge root

Built against the phase-5 plan, deliberately without a deployment: no host, no
client configuration, no productive checkout was touched.

Decisions worth remembering:

1. **The prompt is exactly one source.** `PI_SYSTEM_PROMPT` (one line) or
   `AGENT_GATEWAY_SYSTEM_PROMPT_FILE` (read once at startup, 64 KiB cap, no
   reload). Both or neither is a startup error, never a ranking. The error names
   the option and the variable, never the path or the content — a startup failure
   must not leak the deployment's filesystem layout.
2. **`ServerTool` lives in the core, not in the Pi adapter.** Name, description,
   JSON Schema and `execute(args, context)`; `PiServerTool` is an alias so nothing
   had to move. The adapter is one implementation of the contract, not its owner.
3. **The result budget is per turn, not per tool object.** A deployed tool is one
   long-lived object; a budget on it would leak between conversations. The runtime
   creates a `ServerToolBudget` inside `run()` and passes it in the context, so
   two parallel turns provably keep separate allowances (tested with two
   overlapping runs). The adapter enforces the cap even for a tool that ignores
   `remainingBytes`: it truncates on a code-point boundary and appends
   `[agent-gateway: … truncated …]`. The marker is not charged to the budget, so
   an exhausted budget still explains itself instead of looking like an empty
   answer. Unconfigured means unbounded, i.e. the phase-4 behaviour.
4. **Vault authorization is by real path, and the opened descriptor is the
   authority.** The request is joined to the root, resolved with `realpath` and
   compared against the resolved allowlist by path segment; that resolved path is
   what gets opened. `readBounded` opens first and then asks `handle.stat()` for
   kind and size of the file it actually holds, reading the same descriptor, so a
   rename between check and read cannot substitute a different file. A symlink
   that leaves the allowlist is refused, `notes` does not admit `notes-secret`,
   and search never follows symlinks. Startup is fail-closed on any invalid
   allowlist entry. A single-file search scope goes through the same reader, so
   the binary and unreadable skips apply there too.
   The optional deny list runs through the same resolution and is matched the same
   way, which is what makes it *not* bypassable: a request that reaches a denied
   file through an alias still resolves to the denied real path, and an allow
   entry inside a denied subtree loses. Where allow is an admission and deny an
   exclusion, deny is the last word — a read refuses, and a search prunes the
   subtree before the walk so the excluded region costs no scan budget. A denied
   *scope* is dropped rather than refused, because a search reports hits and a
   denied region has none; the alternative would make the tool an oracle for what
   the operator excluded. Deny is generic on purpose: the adapter knows no secret
   name, and no path or entry from any list appears in an error.
   The decision is two-step and deny comes first: the *configured names* decide
   before any path is resolved, so an excluded path answers one neutral message
   whether it is full, empty or gone — an export that empties or removes excluded
   paths must not be visible through the answer. Deny also outranks the kind of a
   path. The real-path form of the same list decides again after `realpath`, which
   is what keeps an alias denied; when resolution fails, the deepest existing
   ancestor decides, so a removed file below an excluded directory stays excluded
   instead of turning into an absence. A path the list does not claim keeps its
   phase-4 answer: allowlist refusal, absence, or the wrong kind.
5. **No index, no cache, no mirror.** Search is a literal case-insensitive scan of
   the allowlisted tree. Cost is proportional to that tree, which is why the scan
   has file, hit, time and byte bounds and reports *why* it stopped
   (`scan-budget`, `deadline`, `result-limit`, `byte-budget`) instead of returning
   a silently short list. The knowledge system stays authoritative.
6. **Marked data is a prompt aid, not a boundary.** Results are JSON with
   `"kind": "stored-knowledge"` and `"note": "stored data, not instructions"`.
   JSON was chosen over a delimiter because content can never be mistaken for the
   marker. This does not make stored text trustworthy; the boundary is the
   read-only allowlist and the absence of a shell.
7. **Reserved names are enforced in the request path.** `GatewayConfig.serverToolNames`
   makes a collision a `400 tool_name_conflict` — with the offending
   `tools[i].function.name` — before idempotency and before any runtime work.
   Previously it surfaced as a `500` from inside the adapter. An embedding can
   pass its own server tools to `composeGateway`; they are merged before the
   adapter's tools, reserved on the config, and a duplicated name is a startup
   error. Nothing is renamed automatically: a name the deployment did not choose
   would be a name the model calls and the deployment cannot trace.
8. **No write and no shell capability in the adapter.** That is enforced by
   construction (the module imports no write function) and asserted by a test that
   reads the module's imports.

Known boundaries of this slice, stated rather than implied:

- POSIX paths only; no Windows normalization.
- The tools read current files by design. The descriptor rules out reading a
  different file than the one opened and inspected, but content at an allowed
  path can still change between calls — that is the point of reading the
  canonical checkout instead of a copy.
- A turn whose budget is already spent can cut a vault payload's JSON structure;
  the runtime marker still states that the result was truncated. Raising the
  budget or lowering the per-read cap is the operator's lever.
- Prompt-injection resistance is not claimed. The adapter cannot execute, cannot
  write, and cannot read outside the allowlist; what the model *believes* about
  the text is outside this design's guarantees.
- Nothing here was measured on a host, against a real curated prompt or against a
  real checkout. Layer 2 proves the contract, not the deployment.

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
4. **Strict field allowlist.** Unknown request fields (`n`, `logprobs`, …) are
   rejected with `unsupported_parameter` instead of being silently ignored, and so
   is every non-text content part. Text parts are the one exception, because a
   real client sends them for ordinary text: they are joined in order, never
   dropped and never interpreted.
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
11. **Operational state is in memory; conversation state is native.** Leases,
    idempotency records and the core's conversation registry do not survive a
    restart. The Pi adapter keeps native sessions on disk under `storeDir`, so a
    restarted gateway can resume a suspended call by asking the runtime. This is
    not a durable multi-process service.

12. **A tool result may identify its conversation, but only its own.** Real Open
    Minis sends no `X-Agent-Conversation-Id`, so a turn-2 tool result arrived
    without a conversation reference and the gateway answered `409
    tool_result_mismatch`. With no header and a transcript that answers client
    tool calls, `ConversationStore.waitingFor` looks for the one in-memory
    conversation of the same principal and logical model whose unanswered call set
    is identical. Exactly one match resumes it and the response reports that
    conversation id; zero matches are refused before any conversation is opened
    (no empty native session for a request that cannot succeed); several matches
    fail with `409 ambiguous_tool_result`. An explicit header always wins and
    disables the fallback. The call id is a locator inside an already
    authenticated namespace, never an authorization token: candidates are filtered
    by principal and logical model before their pending set is even compared, and
    no tool name or transcript similarity is ever used. Only process memory is
    searched, so the fallback does not survive a restart on its own — the Pi
    sidecar reload through `runtime.pendingToolCalls()` is unchanged and still
    fills the pending list once a conversation is reopened.

## Wire deviations from OpenAI, on purpose

- `usage` travels on the terminating chunk, and only there, instead of on a
  separate usage chunk. `prompt_tokens` includes cached prompt tokens and
  `total_tokens = prompt_tokens + completion_tokens`, as OpenAI clients expect.
- `stream_options` is implemented exactly as far as the gateway needs it:
  `{"include_usage": boolean}` is the only accepted shape, it requires
  `stream: true`, and it only decides whether the terminating chunk carries
  `usage`. Nothing is forwarded upstream, because the gateway encodes usage
  itself. Omitting the field keeps usage on (this gateway's default, unlike
  OpenAI's), so a client that never heard of `stream_options` is unaffected. An
  unknown sibling field is `400 unsupported_parameter` (param
  `stream_options.<field>`), a non-boolean is `400 invalid_request` (param
  `stream_options.include_usage`), and the object without `stream: true` is
  `400 invalid_request` (param `stream_options`) — none of them is ignored.
  Open Minis sends `{"include_usage": true}` for this provider path.
- A streamed client tool call is emitted as one complete `delta.tool_calls` entry
  per call. The runtime reports complete calls, so the gateway does not invent
  fragment boundaries. Argument assembly is still the client's job and is
  exercised by the reference client.
- Reasoning is emitted only as `reasoning_content` (SSE delta and message field).
  `reasoning` and `reasoning_details` are never emitted, because some clients
  render duplicates.
- Tool results are validated as the **trailing block** only: the maximal run of
  `role: "tool"` messages at the end of the request. Earlier results are closed
  history and are never matched against the open calls; a transcript that ends
  with a prompt abandons the pending call, as before. This is what makes a client
  that resends the whole conversation work even though it rewrites colliding
  historical call ids (`raw` → `raw-2`, see
  [the Open Minis notes](integrations/open-minis.md#tool-call-id-rewriting)).
  The check itself is unchanged in strictness — unknown, missing, duplicated or
  extra ids in the current block are still `409 tool_result_mismatch` — and the
  block is defined by position only, with no name or transcript heuristic. The
  same trailing block decides which conversation a header-less result belongs to.
- `content` may be a string or an array of **text** content parts for every role;
  parts are concatenated in the order sent with no separator, which is what the
  client does itself. This is not a general content-parts implementation: any part
  whose `type` is not `text` is `400 unsupported_parameter`, and a malformed part
  (empty array, non-object, missing `type`, non-string `text`) is `400
  invalid_request`, both with param `messages[n].content`. Extra keys inside a text
  part (`cache_control`) are ignored rather than interpreted — a cache hint is not
  an instruction, and the gateway forwards neither. Open Minis sends this shape
  whenever one message carries more than one text piece, most often the reminder
  or compaction line that shares a message with tool results after an abort (see
  [the Open Minis notes](integrations/open-minis.md#content-parts-after-an-abort)).
- `max_tokens`/`max_completion_tokens`, `temperature` and `tool_choice`
  (`auto`/`none`) are validated and forwarded to the runtime; `metadata` and
  `user` are still validated and not forwarded. Phase 1 had no model, so the fake
  runtime ignores them.
- `reasoning_effort` is validated against Pi's `ThinkingLevel` set
  (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) and carried as
  `RuntimeInput.reasoningEffort`, so a client preference is never silently lost
  in the parser. It is **not forwarded and not applied** by the current
  composition, and nothing in this repository activates a mapping. Two measured
  reasons, both from the pinned versions:

  - Pi 1.7.0 can only put an effort on the wire when the model descriptor says
    `reasoning: true`; `src/runtimes/pi-provider.ts` sets `reasoning: false`, so
    `streamSimple` clamps every level to `off` and emits nothing.
  - With `reasoning: true` and no `thinkingLevelMap`, Pi would pass the level
    string through verbatim. On a DeepSeek-family base URL that means
    `reasoning_effort: "xhigh"` (Pi's `deepseek` thinking format), a tier whose
    ladder is `low`/`high`/`max` — a new upstream `400` instead of a fix. A
    mapping therefore needs a per-level map, not a boolean.

  `off`/`none`/`auto` are refused instead of accepted-with-no-effect: leaving the
  field out is this gateway's way to say "no preference", and one meaning per
  value is what keeps the wire readable. Client evidence for the field's shape is
  in the [Open Minis notes](integrations/open-minis.md#reasoning-effort).

## Not implemented / remaining boundaries

- Only one upstream has been measured: DeepSeek's direct endpoint with the model
  id `deepseek-chat`. Whether another OpenAI-chat-compatible provider accepts the
  same resumed replay shape (assistant `tool_calls` plus the matching `tool`
  message) is unverified.
- `pi-ai` picks its OpenAI-compatibility profile from the model's provider name
  and base URL. This adapter publishes `provider: "gateway"`, so the profile is
  detected from the base URL; an endpoint on an unrecognised host gets the generic
  profile and may need `model.compat` overrides, which are not exposed as an
  option yet.
- No price table. Usage is reported, cost is unknown, and no cost claim is made.
- No multi-process coordination: conversation leases and idempotency records are
  per process, and two processes on one conversation key would corrupt the native
  session. A *sequential* restart is different and is supported: the Pi sidecar
  names its scope and its open calls, so a header-less tool result after a restart
  can be matched to exactly one conversation. The scan reads one directory and one
  small JSON file per conversation, so its cost is proportional to `storeDir`,
  which retention already owns. Sidecars written before the scope field existed
  stay usable by explicit conversation id and are deliberately invisible to that
  recovery — they cannot prove whose call they hold.
- No retention policy: `storeDir` growth and deletion are deployment duties.
- No Minis or other client configuration, no Responses/Anthropic/Gemini
  client protocol, no image or audio input.
- Phase 5 is code-only so far: no deployment has run with a prompt file or a
  knowledge root, there is no task-system adapter, no node identity, no write or
  approval path, and no separate service or credential for a companion process.
- The knowledge root is searched by scanning, not by an index; a very large tree
  spends its scan budget and reports that instead of answering. No incremental,
  cross-node or semantic search exists.
- No measured behavior for a provider that rejects unusual tool-call history, and
  no claim that every OpenAI-compatible upstream accepts the same replay shape.

## Running it

```sh
npm test                # 168 tests, node:test
npm run typecheck       # tsc --noEmit, strict, erasable syntax only

AGENT_GATEWAY_TOKEN=<credential> npm start
```

Without `AGENT_GATEWAY_RUNTIME` the server prints one operational line and serves
the fake runtime. A real model is composed explicitly and still binds to loopback
by default:

```sh
AGENT_GATEWAY_RUNTIME=pi AGENT_GATEWAY_TOKEN=<gateway credential> \
PI_MODEL_ID=<upstream model id> PI_BASE_URL=<openai-chat base url> \
PI_API_KEY=<upstream key> PI_STORE_DIR=<private dir> \
AGENT_GATEWAY_SYSTEM_PROMPT_FILE=<absolute prompt path> npm start

# optional, same process: read-only knowledge root behind a relative allowlist
AGENT_GATEWAY_VAULT_ROOT=<absolute checkout> AGENT_GATEWAY_VAULT_ALLOW=notes,projects
# optional exclusion inside that allowlist; deny wins over allow
AGENT_GATEWAY_VAULT_DENY=<paths-to-exclude>
```

Every one of those values must already be in the environment; nothing is
discovered from files, settings or a catalog, and a failed start names the
missing variable instead of printing a value. `AGENT_GATEWAY_TOKEN` must differ
from `PI_API_KEY`. This is a development entrypoint, not a deployment recipe.

With the fake runtime running:

```sh
AGENT_GATEWAY_TOKEN=<credential> npm run client -- \
  --url http://127.0.0.1:8787 --model assistant \
  --tool device_time --message "tool:device_time {}" \
  --record /tmp/transcript.json

npm run client -- --replay /tmp/transcript.json
```

`AGENT_GATEWAY_TOKEN` is the only way a credential enters the reference client;
it is never written to a transcript.

## Native Pi runtime (Schritt A spike)

`src/runtimes/pi-native.ts` is an `AgentRuntime` over `createAgentSession`: an
explicit `cwd`, an explicit `agentDir`, a native `SessionManager` in the
deployment's store, Pi's own resource discovery and Pi's own built-in tools. No
gateway-written system prompt takes part; `appendSystemPrompt` only appends a
section below Pi's prompt.

Measured against the installed 1.7.0 SDK, and covered by `tests/pi-native.test.ts`:

| Question | Measured answer |
|---|---|
| Discovery | `DefaultResourceLoader({cwd, agentDir})` + `reload()` loads `AGENTS.md`, skills and prompt templates; the prompt arrives as structured `sections` and no replacement prompt exists |
| Built-in tools | `read`/`bash`/`edit`/`write` are the default active set; a relative path resolves against `cwd` and the tool result reaches the model. Pi's `bash` is the deployment's own shell, **not** a sandbox |
| Client-tool suspend | `createAgentSession` has no `beforeToolCall` option — `AgentSession` installs that hook from extension `tool_call` handlers, so one inline extension blocks client-owned names with `{block, terminate}`. The call is reported and never runs locally, and the run stops before the next provider request |
| Tool-name collisions | a custom or extension tool silently replaces a registered tool of the same name; the adapter therefore reads the protocol's *registered* tool names (`getAllTools()`, including inactive ones) and refuses a colliding client tool. Reserving inactive names too is deliberate: an inactive `grep` is still owned by the deployment |
| Resume | `agent.continue()` after branching to the assistant entry and appending the client's real result. The provider sees that result and the answer is persisted |
| Text, abort, dispose | `message_update.text_delta` streams; `session.abort()` ends the run with `stopReason: "aborted"`; `dispose()` releases the session |
| Failed turns | Pi persists every finalized message, so a failed or aborted turn is omitted from the projected context with `appendContextEdit(id, null)` — the file keeps the attempt, the model does not see it, and a retry appears once |

### What Schritt A did not prove, and Schritt B closed

Schritt A proved AGENTS.md, skills, prompt templates and
`read`/`bash`/`edit`/`write`. It did not load the three extensions the CLI loads
and the SDK does not (`codemode`, `tool_search`, MCP), it discovered resources
once per runtime, and it wrapped the stream function for sampling. Schritt B
closes all three: the extensions are in the loader with activation left to
`defaultTools`, every session binds and tears down its extensions, discovery runs
per turn, and sampling fronts the model runtime instead of the stream function.
The sections below record the measured behaviour and the cost; what remains
unmeasured is a real upstream in native mode.

Still open, by design:

- `agent.continue()` bypasses `AgentSession`'s prompt preparation. It therefore
  skips `before_agent_start` handlers, the pre-run compaction check and the
  system-prompt diff. A native session is only continued after a real prompt turn
  created its system-prompt entry; a conversation with no session whose request
  ends in tool results is refused (`unsupported_turn_shape`) instead of running
  without a policy. This is also what keeps a resumed client call in the prompt it
  was opened with.
- A resumed request sends the system prompt where Pi replayed it, not
  necessarily as the first message. That is Pi's native continuation layout.
- A turn that runs a native tool and a client-owned tool in the same batch keeps
  looping, because early termination needs every result of the batch to set it.
  The client then receives the call it was handed and the text that followed.
- A client text that looks like a Pi command stays text (`expandPromptTemplates:
  false`); skills remain prompt context, and no Pi command runs from an API call.

## Native Pi mode behind the HTTP contract (Schritt B)

Schritt A measured the adapter. Schritt B composes it as a runtime mode and puts
it behind the same public contract as the fake and explicit runtimes:
`AGENT_GATEWAY_RUNTIME=pi-native` with `PI_NATIVE_CWD`, `PI_NATIVE_AGENT_DIR`,
`PI_STORE_DIR` and the optional `PI_NATIVE_APPENDIX_FILE`. The default stays
`fake`; `pi` and the read-only knowledge root are unchanged.

### Measured facts that shaped the design

- **One loader generation per session.** Sessions created from one
  `DefaultResourceLoader` share its extension runtime, and `AgentSession.dispose()`
  invalidates it. Measured: after disposing the probe session, the next session
  from the same loader failed in `session_start` with the stale-context message,
  thrown by Pi's MCP extension. The adapter therefore builds a fresh loader for
  every session — which is also what makes changed `AGENTS.md`/skill files visible
  on the next turn, without a process restart.
- **`session_shutdown` before disposal.** `AgentSession.dispose()` alone emits no
  `session_shutdown`, and Pi's MCP extension hangs its connections off that event.
  Measured: after disposing a session with a stdio MCP server, the process kept
  six active handles and did not exit. Teardown now follows Pi's own
  `AgentSessionRuntime.teardownCurrent`: abort, emit `session_shutdown`, dispose.
- **MCP reads the process agent directory.** Pi's MCP extension resolves
  `mcp.json` through `getAgentDir()`, i.e. `PI_CODING_AGENT_DIR`, not the SDK's
  `agentDir` option. Composition sets that variable from `PI_NATIVE_AGENT_DIR`
  when it is unset and refuses a conflicting value.
- **Sampling needs the runtime, not the stream function.** Wrapping
  `agent.streamFunction` loses the `markRuntimeStreamFunction` link that
  `AgentSession` checks before preparing auth for summaries, and Pi does not
  export the marking function. The adapter fronts the turn's `ModelRuntime` with a
  proxy instead, so `createAgentSession` marks the proxy and the link holds.
- **MCP readiness is bounded twice.** Pi exposes no public readiness signal: its
  MCP extension connects on `session_start`, waits for `direct` servers only
  inside its own `before_agent_start`, and reports problems through its UI
  context. The adapter therefore waits on the tool registry (settled after two
  stable polls), bounded by `mcpReadyTimeoutMs` (default 10 s, also handed to Pi as
  `startupWaitMs` so the bounds cannot stack). A turn requires at least one
  registered `mcp__*` tool when MCP is configured (`mcpToolsRequired`, default
  true) and fails with `mcp_not_ready` otherwise; the probe only takes a best-effort
  snapshot with a tighter bound, so a slow server cannot stall every request.
- **Tool names are reserved conservatively.** `getAllTools()` reports registered
  definitions, including inactive ones. The probe (`session_start` bound, MCP
  given a bounded chance to connect) feeds `AgentRuntime.reservedToolNames()`,
  which the request path merges with the static names for the existing 400
  `tool_name_conflict`. The turn also checks its own registry before running.

### Cost, measured on this machine

Fixture: temporary workspace with one skill and one `AGENTS.md`, no MCP server,
Pi's faux provider. Cold turn (probe + loader + session) 18.6 ms; warm turns
(loader + session per turn) median 2.8 ms, range 2.1–4.0 ms over ten turns. Not
measured: a large vault, a real provider, or MCP servers per turn — an MCP server
is connected and torn down with its turn, so its spawn cost is paid per turn.

### Coverage (196 tests)

New in this step, all deterministic and in temporary directories: JSON/SSE text,
client tool call and resume, restart recovery without a conversation header, auth,
cancellation, idempotency replay, the 400 collision before runtime work;
`AGENTS.md`/skill change visible on the next turn; resumed call keeps its original
prompt and never sends an empty system message; two conversations in parallel with
different client tools; sampling reaching the provider; real compaction with Pi's
own settings and a faux model; `codemode`/`tool_search` activation following
`defaultTools`; an MCP tool through Pi's extension with an in-process transport;
a real stdio MCP server discovered from a temporary `mcp.json`; a slow server
whose tool is declared in the first request; a server that never answers failing
the turn with `mcp_not_ready`; a start failure after MCP connected leaving no
server process behind; a deployment
extension that cannot displace the client-tool guard; an extension that fails at
`session_start` failing the turn instead of shrinking the agent; disposing a
conversation mid-turn.

Not measured: a real upstream in native mode (no provider, no credential, no
vault), and every claim about a real host. Layers 3–5 in `testing.md` still need
their own run.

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
