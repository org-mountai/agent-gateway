# API contract

Status: implemented for the fake runtime and the Pi adapter against a fake
upstream model, 2026-11-30. No real provider has been contacted.

## Scope

The first protocol is OpenAI Chat Completions with text and function calling.
The gateway accepts standard fields needed by the target client and rejects
unknown or unsupported behavior explicitly. It must not claim broad OpenAI
compatibility based only on a successful text response.

## Endpoints

### `GET /healthz`

Returns liveness and a non-sensitive build/version identifier. It does not
reveal configured providers, users, paths, sessions or credentials.

### `GET /v1/models`

Returns only logical models enabled for the authenticated client. Example:

```json
{
  "object": "list",
  "data": [
    { "id": "assistant", "object": "model", "created": 0, "owned_by": "agent-gateway" }
  ]
}
```

A logical model names an agent/runtime policy, not necessarily a raw upstream
model.

### `POST /v1/chat/completions`

Supports `stream: false` and `stream: true`. `messages`, `tools`, `tool_choice`,
`temperature`, `max_tokens` (or its current name, `max_completion_tokens`),
`reasoning_effort`, `stream_options` and client metadata are validated before a
runtime starts.

### Token cap

`max_completion_tokens` and `max_tokens` are the same field under two names and
share one rule: a positive integer, forwarded as the runtime's `maxTokens`. A
client may send either name or both:

| Sent | Result |
|---|---|
| one of them | that value is the cap |
| both, equal values | that value is the cap |
| both, different values | `400 invalid_request_error`, code `invalid_request`, param `max_completion_tokens` |
| a value that is not a positive integer | `400 invalid_request_error`, param is the field that was sent |

A disagreement is never resolved by preferring one field. Rejecting it keeps the
cap the client asked for and the cap the model was given identical.

The idempotency fingerprint covers the request body as sent, so the two names with
the same value are two different requests: a client retrying under one
idempotency key must repeat the same field name it used the first time.

### Usage report

`usage` is always encoded by the gateway and rides on the terminating streamed
chunk; it never becomes a chunk of its own. `stream_options` controls only that
report:

| Request | Result |
|---|---|
| `stream_options` omitted | `usage` on the terminating chunk (gateway default) |
| `{"include_usage": true}` | same as above |
| `{"include_usage": false}` | terminating chunk carries no `usage`; deltas and `finish_reason` are unchanged |
| `stream_options` without `stream: true` | `400 invalid_request_error`, param `stream_options` |
| any field other than `include_usage` | `400 unsupported_parameter`, param `stream_options.<field>` |
| `include_usage` that is not a boolean | `400 invalid_request_error`, param `stream_options.include_usage` |

Nothing in `stream_options` is forwarded upstream. Non-streamed responses always
report `usage`, because there is no stream to suppress it in.

### Reasoning effort

`reasoning_effort` is the one field that describes the client's *wish* about
reasoning depth without being allowed to own it.

| Sent | Result |
|---|---|
| omitted | no client preference; the deployment's reasoning default applies |
| `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"` | accepted, validated, recorded on the runtime input |
| any other string, including `"off"`, `"none"` and `"auto"` | `400 invalid_request_error`, code `invalid_request`, param `reasoning_effort` |
| a non-string (number, boolean, `null`, array, object) | same refusal |

"Off" is not a value here: a client that wants no influence over reasoning omits
the field, so every accepted value means exactly one thing.

Authority is unchanged by this field. The system prompt, the server tools, the
session and the deployment's reasoning default stay server-owned, and the value
is a sampling preference next to `temperature` — not a policy switch. On a
deployment whose model path has no effort mapping (the current composition: Pi's
`openai-completions` with `reasoning: false`) the value is accepted and recorded
but **not applied**: the answer is produced under the server default, and the
gateway makes no claim that the requested depth was honoured. Documenting that
inertness is deliberate; a silent acceptance without saying so would be a false
promise, and a `400` for a level the client's UI chose would break the client
rather than protect the server. See
[implementation notes](implementation-notes.md#wire-deviations-from-openai-on-purpose).

## Request identity

The preferred transport is an authenticated extension header:

| Header | Meaning |
|---|---|
| `X-Agent-Conversation-Id` | client-generated stable ID for one conversation/branch |
| `X-Agent-Device-Id` | opaque authenticated device identifier, if the deployment uses devices |
| `Idempotency-Key` | unique key for one logical request |
| `X-Agent-Request-Id` | optional correlation ID for diagnostics; not an idempotency substitute |

Authentication is `Authorization: Bearer <credential>` unless a deployment
adapter explicitly specifies another mechanism. The gateway derives the client
identity from the credential, not from an untrusted header claiming a user.

Header values are bounded, validated and never used directly as filesystem
paths. The gateway namespaces conversation IDs by authenticated principal and
logical model. A random UUID alone is not authorization to open an existing
conversation.

If the client cannot send these headers per conversation, a transcript that
answers client tool calls may identify its conversation by the call ids the
gateway itself handed out. That fallback is deliberately narrow:

| Condition | Result |
|---|---|
| `X-Agent-Conversation-Id` present | authoritative; no fallback is attempted |
| header absent, transcript carries no tool result | a new conversation id is generated, as before |
| header absent, tool results, exactly one conversation of this principal and logical model waits for exactly this call set | that conversation is resumed; the response reports its id |
| header absent, tool results, no such conversation | `409 conflict_error`, code `tool_result_mismatch`, and no conversation is opened |
| header absent, tool results, more than one such conversation | `409 conflict_error`, code `ambiguous_tool_result` |

The scope is not negotiable: candidates are only the conversations of the
authenticated principal and the requested logical model, and a conversation
matches only when its unanswered call set is *identical* — not overlapping, not
similar, and never by tool name or transcript resemblance. The call id locates a
conversation inside a namespace the bearer credential already established; it is
not a capability and must not be treated as one.

A conversation is a candidate while the gateway holds it in memory **and** while
the runtime can still find it in what it persisted. On the Pi adapter that is the
conversation's own routing metadata, which records the scope it belongs to and the
calls it still waits for, so a restarted gateway answers a header-less tool result
without a second index, a second store or a loosened check. The candidate rule is
unchanged: same principal, same logical model, identical call set; zero matches
stays `tool_result_mismatch` and several stay `ambiguous_tool_result`. Persisted
state that cannot name its scope (a version-1 record, or a runtime driven without
one) is simply not a candidate — it remains usable by its explicit conversation
id, it just cannot be recovered by call id.

## Standard messages

The adapter translates `system`, `developer`, `user`, `assistant` and `tool`
messages into the runtime's native representation.

`content` is either a string or an array of **text** content parts, for every
role:

| Content | Result |
|---|---|
| a string | used as sent |
| `[{"type":"text","text":"…"}, …]` | parts concatenated in the order sent, no separator |
| an array containing any other `type` (`image_url`, `input_audio`, `file`, …) | `400 invalid_request_error`, code `unsupported_parameter`, param `messages[n].content` |
| an empty array, a non-object part, a missing/empty `type`, a non-string `text` | `400 invalid_request_error`, code `invalid_request`, same param |

Extra keys inside a text part (`cache_control`, provider metadata) are ignored, not
interpreted: the part is plain text, and a cache hint is neither forwarded nor
turned into prompt content. Text parts exist because real clients send them —
Open Minis emits several text blocks in one message whenever text shares a message
with tool results ([notes](integrations/open-minis.md#content-parts-after-an-abort)).
Audio and image parts stay refused: this route is text-only, and dropping an
attachment silently would answer a question the model never saw.

- Incoming `system`/`developer` content is client context, not a permission to
  replace the server-owned system policy.
- Assistant tool calls and subsequent tool results are matched by tool-call ID.
- Tool output is data, never a grant of additional permissions.
- Image/audio support is excluded from the first milestone unless the target
  runtime and model route explicitly support it.

## Client tools

A normal client request supplies the function schemas it can execute. The
runtime may answer with ordinary OpenAI tool calls:

```json
{
  "finish_reason": "tool_calls",
  "message": {
    "role": "assistant",
    "tool_calls": [
      {
        "id": "call_...",
        "type": "function",
        "function": { "name": "device_time", "arguments": "{}" }
      }
    ]
  }
}
```

For streaming, tool-call deltas follow OpenAI's indexed `delta.tool_calls`
format. Arguments are not considered valid until the final complete JSON value
has been assembled and validated. Every stream terminates according to the
selected protocol; cancellation must not produce a fabricated successful tool
result.

The client then returns the assistant tool-call message and one `role: "tool"`
message for each result in the next request. The runtime resumes and may issue
further client calls or final text.

**Server tool names are reserved.** A deployment that executes its own tools
declares their names to the gateway. A client tool with the same name is refused
before the request reaches the runtime:

```json
{
  "error": {
    "message": "Tool name \"vault_read\" is reserved by the server.",
    "type": "invalid_request_error",
    "code": "tool_name_conflict",
    "param": "tools[0].function.name"
  }
}
```

Only the name the client already sent is echoed; nothing about the server tool's
arguments, results or configuration is disclosed. Server tool execution itself
remains invisible on the wire: no server tool ever appears as a client `tool_call`,
no result is reported, and a turn whose results were truncated to the
deployment's per-turn budget still completes normally — the truncation marker is
part of the model's context, not of the HTTP response.

**Only the trailing block is the answer.** Tool results are validated as the
maximal run of `role: "tool"` messages at the end of the transcript, and nothing
else:

| Transcript | Result |
|---|---|
| ends with tool results that answer the open call set exactly | accepted; those calls are consumed |
| ends with tool results, one id unknown, duplicated, missing or extra | `409 tool_result_mismatch` |
| ends with a non-tool message (a prompt, an assistant turn) | no tool answer at all: nothing is validated and the pending call is abandoned |
| earlier tool results, followed by a later user or assistant message | closed history, never matched again |

Historical results are deliberately not compared to the open calls. A client that
resends the whole conversation may legitimately show an older result under a
different id — the first client rewrites colliding call ids, so `raw` becomes
`raw-2` in both halves of the pair
([notes](integrations/open-minis.md#tool-call-id-rewriting)). Matching history
would refuse a correct request; matching only the trailing block cannot, because
the open set is consumed only by the current answer. The block is defined by
position alone: no tool-name matching, no transcript similarity, no heuristic.
The same rule decides which conversation a header-less tool result belongs to, so
recovery also uses the trailing block only.

### Conversation continuity and deltas

The gateway keeps one native runtime conversation per authenticated
principal + logical model + `X-Agent-Conversation-Id`. Two request shapes are
supported and tested:

- full history, as an ordinary OpenAI client sends it;
- a delta containing only the new turn, or only the tool results that answer the
  pending call (`"messages": [{"role":"user",…}]`).

A delta is accepted because the runtime owns the earlier turns. On the Pi adapter
this is a native session on disk; a runtime without persistence must be given the
full history. A request that repeats old history is never re-imported, so a client
may resend context messages without duplicating them.

After a gateway restart, the core asks the runtime for the pending tool calls
(`RuntimeConversation.pendingToolCalls()`) and keeps validating the client's
result against them; a result that answers nothing is still `409
tool_result_mismatch`. This endpoint does not promise pending state for a runtime
that does not expose that capability.

`tool_choice` supports `"auto"` and `"none"`. `"required"` and a named function
have no neutral meaning in the pinned runtime and are rejected with `400
unsupported_parameter` (param `tool_choice`) before any runtime starts. A runtime
that cannot express a value fails the turn with `unsupported_tool_choice` instead
of silently ignoring it.

### Idempotency

A repeated idempotency key with a different body is `409 Conflict`. A repeated
equivalent request receives the recorded response or an explicit in-progress
status; it never automatically re-executes a client or server side effect.

Exactly-once external effects cannot be guaranteed by HTTP alone. Tools that
need this property must provide their own operation IDs and idempotent executor.

## Limits and explicit errors

Initial implementation limits will be configurable and tested for:

- body and message size;
- number and schema size of tools;
- request duration and idle stream timeout;
- concurrent runs per principal and conversation;
- maximum agent steps and server tool calls per prompt.

Concurrency inside one conversation is rejected rather than queued: a second
prompt that arrives while a turn is running gets `409` with code
`conversation_busy`. Conversations of different principals or logical models are
independent and never contend.

Errors use a consistent OpenAI-style `error` object with safe machine-readable
codes. Validation/authentication/authorization/conflict/rate-limit/upstream and
adapter errors are distinguishable. Raw provider payloads, stack traces and
system prompts are not returned to clients.

## Compatibility test matrix

A conforming first milestone must demonstrate:

- plain non-streaming text;
- plain streaming text with Unicode split across chunks;
- one client tool call, streamed and non-streaming;
- parallel client tool calls if advertised as supported;
- tool result resume and final response;
- server tool call that remains invisible as a client execution request;
- client disconnect and abort;
- repeated equivalent and conflicting idempotency keys;
- wrong/unknown conversation or tool-call reference;
- authentication and model allowlists;
- upstream timeout and malformed provider output;
- `GET /v1/models` filtered by client permissions.

Reasoning aliases (`reasoning_content`, `reasoning`, `reasoning_details`) must
be normalized deliberately. Sending the same reasoning under multiple aliases
can cause known clients to display it more than once.
