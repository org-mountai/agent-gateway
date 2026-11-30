# Bifrost integration notes and test plan

Status: documentation and source research only, 2026-11-30. Nothing was installed
or measured: no Bifrost instance, provider entry or virtual key exists, and no step
below has run. **The deployed Bifrost version is not known yet** — record it before
the first request, because every statement here is provisional until the running
build is named.

Labels: **documented** (stated on `docs.getbifrost.ai`), **source-derived** (read
out of the repository, promised nowhere), **to verify** (a test step, not a fact).
Bifrost is the preferred front door, not a dependency: the direct route stays
supported.

## 1. Route and three credentials

```text
Open Minis ──(virtual key)──> Bifrost ──(gateway service credential)──> Agent Gateway ──(upstream key)──> model
```

| Leg | Credential | Held by | Scope |
|---|---|---|---|
| client → Bifrost | virtual key `sk-bf-…` | the client | one provider, one model, own budget and rate limit |
| Bifrost → gateway | gateway service credential | Bifrost provider key | one principal, its allowed logical models |
| gateway → upstream | upstream provider key | the gateway unit | unchanged by Bifrost |

Never reused across legs: Bifrost does not authenticate the gateway's clients, and
a virtual key is not a gateway credential — the gateway verifies its own hop.

## 2. A custom provider is not a transparent proxy

Bifrost's documentation never promises that a custom provider's response is
forwarded untransformed. It documents a pipeline that parses the upstream response
into its own schema and serialises it back, plus features that rewrite it. Whether
a field survives is a measurement, not a citation.

Source-derived, and why this matters: raw upstream bytes are re-emitted only when
the provider's own name is `openai` (`openAIRawPassthrough` requires
`extra.Provider == schemas.OpenAI`, a captured `RawResponse` and no
`ConvertedRequestType`). A custom provider is registered under its own name and
therefore takes the **normalising** path; raw capture additionally needs
`send_back_raw_response`.

| Consequence | Why it matters |
|---|---|
| `extra_fields`, `system_fingerprint`, possibly `null` `usage` in body and chunks (source-derived: `ExtraFields` has no `omitempty`) | the client parses a shape the gateway never produced |
| Reasoning under **both** `reasoning` and `reasoning_content`, plus a synthesised `reasoning_details` entry (source-derived: dedicated `MarshalJSON` methods) | exactly the duplicate-reasoning regression in [testing](../testing.md#known-client-specific-regression-to-include) |
| Stream frames re-framed; buffered finish/usage frames may be bundled (documented) | chunk count and boundaries belong to Bifrost |
| Compat plugin can convert the request type, drop parameters, clamp token caps (documented) | a chat→responses conversion bypasses the only shape this gateway serves |

So "Bifrost is transparent" is the first assumption to falsify, not a basis for
implementation. A difference that cannot be configured away makes the direct route
the supported deployment, and the gateway grows no layer to hide it
([architecture](../architecture.md#6-model-and-network-routing)).

**Optional experiment, not a plan:** the built-in `openai` provider with
`base_url` on the gateway does satisfy that raw branch (plus
`send_back_raw_response`, or the `x-bf-send-back-raw-response: true` header). It
also occupies the `openai` slot, forces a virtual-key allowlist of `openai`, mixes
real OpenAI traffic with gateway traffic and forwards provider headers. Worth one
try if 5.7 fails; never the default.

## 3. Configuration surface

All **documented**; re-read against the deployed version. Angle brackets are
placeholders.

```json
{
  "providers": {
    "<provider-name>": {
      "keys": [{ "name": "<key-name>", "value": "env.<GATEWAY_CREDENTIAL_VAR>", "models": ["*"], "weight": 1.0 }],
      "network_config": { "base_url": "https://gateway.example.internal:<port>", "default_request_timeout_in_seconds": 120, "stream_idle_timeout_in_seconds": 15 },
      "custom_provider_config": { "base_provider_type": "openai",
        "allowed_requests": { "list_models": true, "chat_completion": true, "chat_completion_stream": true } }
    }
  }
}
```

A partially specified `allowed_requests` sets every unlisted operation to `false`,
so those three are the only allowed request types — the intended least-privilege
set. `list_models` appears in that field's example but not in the prose operation
list: set it explicitly and prove it in 5.1.

**Base URL without `/v1`.** Default paths are `/v1/chat/completions` and
`/v1/models`, appended to `network_config.base_url` (source-derived:
`buildRequestURL`/`GetRequestPath`). One docs example shows a `base_url` ending in
`/v1`, which cannot hold here — it gives `/v1/v1/…`. Give the origin only, use no
`request_path_overrides`, and settle it from the gateway's request log in 5.1/5.2.

**Streaming.** The gateway ends with `data: [DONE]` and puts `usage` on the
terminating chunk ([API contract](../api-contract.md#usage-report)), so
`does_not_send_done_marker` stays `false` — `true` would discard exactly that
chunk. `wait_for_usage` stays `false` and is exercised once in 5.3, and
`stream_idle_timeout_in_seconds` stays low so a silent upstream fails in seconds.

**Governance.** One virtual key for the client: one `provider_configs` entry for
this provider, `allowed_models` limited to the logical model(s) in use, `key_ids`
`["*"]`, `budgets` as an array, a `rate_limit` block, `is_active: true`,
`disable_content_logging: true`, and an expiry if the key can outlive the test.
`allow_all_providers` stays `false`/omitted, which denies every unlisted provider.

**Client and logging** (excerpt; everything else at defaults):

```json
{ "client": { "enforce_auth_on_inference": true, "allow_direct_keys": false,
  "disable_content_logging": true, "retain_content_in_object_storage": false,
  "allow_per_request_content_storage_override": false, "logging_headers": [],
  "compat": { "should_drop_params": false, "should_convert_params": false } } }
```

`enforce_auth_on_inference` is what makes the virtual key binding on `/v1/*` at
all (default `false`). Not dropping or converting parameters keeps a disagreement
loud: the gateway rejects unknown or conflicting fields on purpose, and a silent
drop would turn that into a wrong answer. Content logging has **no single switch**
— log store, each connector and object storage are configured separately — so "no
content logging" means checking all of them, keeping
`allow_per_request_content_storage_override` off and `logging_headers` empty.

## 4. What is not allowed

- No credential, virtual key, admin password, encryption key or real `config.json`
  in the repo, a fixture, a transcript, an issue or a commit.
- No host address, Tailnet name or port of a real deployment: placeholders only.
- No message contents, tool outputs, prompts or reasoning text in evidence; record
  shapes, counts, timings and status codes.
- No gateway change to accommodate Bifrost: a proxy that alters the contract is
  measured, not accommodated.

## 5. Test plan

Layer 5 of [the verification strategy](../testing.md#layers): the same cases again
with Bifrost in the path; earlier layers say nothing about this one. **5.0
baseline:** record the Bifrost version and how it runs, the applied
`allowed_requests`/compat/logging/raw-capture settings, and one direct-route
measurement of the same requests. Every difference below is measured against it.

**5.1 Model discovery.** `GET /v1/models` with the virtual key (and
`?provider=<name>` if required): status, provider prefixing, whether the call
reaches the gateway's `/v1/models`, whether `allowed_models` filters the list.
Then no key, a wrong key, a key not allowed this provider: refusal, no upstream
call. `model_retrieve` is not granted — confirm it is refused, not forwarded.

**5.2 Non-streaming chat.** `stream: false`, short prompt, `max_completion_tokens`
cap. Record the **full top-level key set** (where `extra_fields`,
`system_fingerprint` and a `null` `usage` appear), whether `usage` matches the
gateway's report, and whether `extra_fields.converted_request_type` is present — a
compat conversion means the chat endpoint was never reached. Conflicting
`max_tokens` + `max_completion_tokens` must surface the gateway's `400`.

**5.3 Streaming.** `stream: true`, then `stream_options` `include_usage` true and
false. Record frame count, delta count, time to first delta, whether `role` arrives
exactly once, where `usage` appears and whether it is duplicated, and that the last
event is one `data: [DONE]`. Compare boundaries with 5.0: a moved boundary is fine
when the concatenated content is identical, duplicated or reordered content is not.
One run with `wait_for_usage: true` verifies the injected `stream_options` is
accepted. Cancellation: abort after the first delta — expect a closed stream, an
aborted gateway turn, no fabricated success, a following request that works, and
note whether Bifrost retried or fell back.

**5.4 Tools.** Synthetic OpenAI client first, then Open Minis: turn 1 offers a test
tool, the model calls it — record `finish_reason`, the call id and length,
`function.name`, whether arguments arrive complete or fragmented, and for streams
the `index` values and how many frames carry `delta.tool_calls`. Return the result
in a **second request with no conversation header** (Open Minis behaviour): the
call-id fallback must resume the conversation, not answer `409`. Two calls must
both resume; an unknown id must be `409`; `tool_choice: "required"` must stay the
gateway's `400 unsupported_parameter`, and a silent conversion is a blocking
finding. The fallback only sees conversations held in memory (a restart needs one
request naming the conversation), and a running or cancelled turn answers `409
conversation_busy` instead of queueing. The tool runs on the client.

**5.5 Usage, cost and limits.** Compare `usage` from the gateway report, the
Bifrost response and the log row; a zero-token row means the stream ended before
the usage chunk was collected. A logical model id in no pricing sheet has no price,
so a dollar budget is **not a defensible limit** here — verify cost stays zero and
report rate limits plus `allowed_models` as the real bound instead of claiming
budget enforcement. Exhaust one request-rate limit deliberately.

**5.6 Errors.** Unknown model, malformed body, unknown request field, wrong gateway
credential, disabled/expired key, exhausted limit, upstream timeout: record status
plus body key set and confirm no credential, path, prompt or upstream payload
leaks. Observe whether Bifrost retried, and whether a retry could duplicate a turn
whose tool call was already returned — the one failure not to accept silently.

**5.7 Reasoning aliases.** With an upstream that emits reasoning, capture every
frame's key set and look for `reasoning` and `reasoning_content` carrying the same
text, a synthesised `reasoning_details` entry, and empty-string reasoning
re-emitted after the reasoning phase. The source predicts all three on the
normalising path; confirm or refute it. If confirmed: keep reasoning off the
client, try the section 2 experiment, or use the direct route.

**5.8 Real client.** Only after 5.1–5.7 are green: one text chat, one read-only
device tool round trip on the phone, cancellation from the UI, leaving/reopening
the conversation — under the recording rules of
[the layer 4 run](../testing.md#real-client-safety-rehearsal). Keep the direct
entry and the default model untouched, so rollback is a provider selection.

**5.9 Closing criterion.** Green means 5.1–5.8 pass against the 5.0 baseline with
the version recorded and the differences written down — never a difference papered
over by changing the gateway, adding a proxy or editing client expectations. A
harmless one (extra keys, a moved boundary, a `null` usage field) is recorded as a
measured deviation with its version; a meaningful one (duplicated reasoning text,
lost tool-call fragments or ids, a rewritten `finish_reason`, a retried
non-idempotent turn) sends Bifrost back out and keeps the direct private route
until its behaviour or configuration changes.

## 6. Open questions for the implementation step

1. Which Bifrost version runs, does it behave as section 2 describes, and does it
   forward `list_models: true` to `{base_url}/v1/models`?
2. Does its `base_url` convention add or omit `/v1`? Decide from the observed hit.
3. Is a config store in use? Without one, dashboard auth, `model_retrieve` and parts
   of governance differ, and pricing reloads on every start.
4. Is content logging off at every destination, connectors included — and with cost
   unknown, are rate limits the only enforceable bound, or is a per-model limit
   configurable?

## 7. Sources

Read 2026-11-30; re-read before any configuration write. On
`docs.getbifrost.ai`: `providers/custom-providers`,
`quickstart/gateway/provider-configuration`, `features/governance/virtual-keys`,
`features/governance/budget-and-limits`,
`features/observability/content-logging`,
`deployment-guides/config-json/client`, `providers/request-options`,
`features/compat-plugin`, `architecture/framework/model-catalog`,
`api-reference/openai-integration/list-models-openai-format`. Source read at `main`
on 2026-11-30, newest visible OSS tag `transports/v2.7.0` (deployed build unknown):
`transports/bifrost-http/integrations/openai.go`, `core/providers/openai/{openai.go,chat.go}`,
`core/schemas/{chatcompletions.go,provider.go}`, `core/providers/utils/utils.go`.
