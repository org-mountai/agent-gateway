# Bifrost integration notes and test plan

Status: **measured, 2026-11-30**, through a real Bifrost instance in front of a
development gateway. A real Open Minis conversation answered text, executed one
device tool round trip, then reopened, was aborted repeatedly and reconnected —
all through it. Sections 1–4 keep the configuration and the reasoning behind it;
section 5 records what those runs established and what they did not. **The deployed Bifrost version is still unknown** — the operator administered
it through Bifrost's own admin surface, and no version string was recorded. Treat
every statement as belonging to an unnamed build.

Labels: **documented** (stated on `docs.getbifrost.ai`), **source-derived** (read
out of the repository, promised nowhere), **measured** (this run), **not measured**
(a gap, not a fact). Bifrost is the preferred front door, not a dependency: the
direct route stays supported.

Measured twice in two independent configurations: the development service described
in section 5.1, and a **second, isolated companion deployment** with its own custom
provider and its own virtual key while every existing object stayed as it was
(section 5.5). Two separate configurations are the point — a second provider and a
second virtual key are how one client can reach two deployments without sharing a
credential or a routing rule.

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

**Measured:** the normalising path is what runs, and it was harmless in this test.
`extra_fields` and the rebuilt response shape were accepted by the client without
any visible difference, and tool calls and their ids survived. A chat→responses
conversion would have failed against this gateway, so none fired. The
reasoning-duplicate row stays untested: this deployment produced no reasoning for
the client, and `reasoning_effort` stayed inert
([API contract](../api-contract.md#reasoning-effort)).

**Optional experiment, not a plan:** the built-in `openai` provider with
`base_url` on the gateway does satisfy that raw branch (plus
`send_back_raw_response`, or the `x-bf-send-back-raw-response: true` header). It
also occupies the `openai` slot, forces a virtual-key allowlist of `openai`, mixes
real OpenAI traffic with gateway traffic and forwards provider headers. Worth one
try if the reasoning-duplicate gap in 5.3 ever turns into an observation.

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
list: set it explicitly; model discovery then uses it, which the run confirmed.

**Base URL without `/v1` — confirmed.** Default paths are `/v1/chat/completions`
and `/v1/models`, appended to `network_config.base_url` (source-derived:
`buildRequestURL`/`GetRequestPath`). One docs example shows a `base_url` ending in
`/v1`, which cannot hold here — it gives `/v1/v1/…`. Give the origin only and use no
`request_path_overrides`; the measured run reached the gateway on both paths that
way.

**The provider key needs its own call.** Creating the provider with a `keys` array
in the same request did not produce a usable key here; the key had to be added
through the provider-keys endpoint (`POST /api/providers/<provider>/keys`) after the
provider existed. Recorded because it turns a one-request setup into a two-step one
that fails quietly otherwise — the provider looks configured and every request
fails on authentication.

**Streaming.** The gateway ends with `data: [DONE]` and puts `usage` on the
terminating chunk ([API contract](../api-contract.md#usage-report)), so
`does_not_send_done_marker` stays `false` — `true` would discard exactly that
chunk. `wait_for_usage` stays `false`; the injected variant was not measured, and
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

## 5. Measured run and what is still open

### 5.1 What was in place (non-secret)

- A Bifrost instance administered through **Bifrost's own admin management** — no
  gateway change, no second proxy, and the deployed version was not recorded.
- One custom provider on the `openai` base pointing at the development gateway:
  `list_models`, `chat_completion` and `chat_completion_stream` only, `base_url` = the
  gateway origin without `/v1`.
- One provider key holding the gateway service credential, added through the
  provider-keys endpoint because the create-provider `keys` array did not take
  effect (section 3).
- One virtual key for the client: that provider only, the one logical model,
  40 requests/hour, content logging off, and — after a real token-based `429` —
  1,000,000 tokens/hour. The raise was a test-key decision, not a new default.
- One private-egress exception: the Bifrost host may reach exactly the gateway's
  private address, nothing wider.
- No other provider, model default, virtual key or routing rule was changed; the
  client's direct provider entry stayed available.

### 5.2 Measured green

| Check | Result |
|---|---|
| model discovery and selection | the client used the provider-qualified logical model (`<provider>/assistant`) from `/v1/models` |
| base URL without `/v1` | the gateway was reached on `/v1/models` and `/v1/chat/completions`, no doubled path |
| non-streaming JSON | answered, no visible difference from the direct route |
| SSE: frames, `[DONE]`, `usage` | streamed text arrived, one terminating `[DONE]`, usage present |
| tool call and resume **without** a conversation header | the real device tool executed on the phone and its result resumed the same conversation through the gateway's call-id fallback |
| normalised response shape (`extra_fields`, rebuilt body) | harmless for this client in this test |
| `reasoning_effort` in the path | inert exactly as documented: accepted, nothing forwarded, the server default stands |
| rate limits | a token-based `429` was real and enforced; the test key's token budget was raised afterwards, the request limit kept |
| reopening a conversation | green; the conversation continued instead of branching |
| cancellation, including repeated aborts | green; each abort left the conversation usable |
| reconnect | green; the recovered turn answered normally |
| resent full transcript (text parts, renamed historical call ids) | green after the two fixes those cases forced |

### 5.3 Not measured

- Reasoning aliases with an upstream that actually emits reasoning. The duplicate
  risk in section 2 is still a prediction: this deployment produced no reasoning for
  the client, so the client's parser never saw two spellings of the same text.
- `model_retrieve`, the `stream_options` permutations, conflicting token limits,
  upstream error mapping and retry behaviour through the proxy.
- Cost, and therefore any dollar budget: no pricing exists for the logical model, so
  `usage` carries no price. Rate limits and `allowed_models` are the enforceable
  bounds here, and that is what should be claimed.
- The Bifrost version — the whole run belongs to an unnamed build.

### 5.4 What would still send Bifrost back out

A meaningless difference (extra keys, a moved chunk boundary, a `null` usage field)
is an accepted, measured deviation. A meaningful one — duplicated reasoning text,
lost tool-call fragments or ids, a rewritten `finish_reason`, a retried
non-idempotent turn — puts the direct private route back in front and keeps Bifrost
out until its behaviour or configuration changes. Nothing in 5.2 required a gateway
change, and none was made.

### 5.5 A second, isolated provider and virtual key (companion deployment)

Measured 2026-11-30, generic by construction: the configuration is the one in
section 3, created from scratch for a second, separate gateway deployment. Two
providers and two virtual keys now exist side by side; no existing provider, model
default, routing rule or client entry was modified, and neither key can reach the
other deployment.

What behaved as expected: model discovery per provider, non-streaming and streamed
text, and the vault-backed answers of that deployment, all through the same client.

**Two separate findings worth recording**, because both fail quietly rather than
loudly, and because they sit on two *different* objects:

| Object | Symptom | What resolved it |
|---|---|---|
| the **provider key** (`GET /api/providers/<provider>/keys`) | The provider itself was reachable and its stored key was the right one, but that key carried the status `list_models_failed`. | A `PUT` on `/api/providers/<provider>/keys/<provider-key-id>` with the **same** configuration and a reachable upstream re-ran validation and set the provider key's status to `success`. Nothing about the key value changed — only the stored status was stale. |
| the **virtual key**'s `provider_configs` entry | Inference did not work even with a healthy provider key: with `allow_all_keys` false and an empty `keys` list, the entry did not point at any provider key, so the request had no credential to use. | The entry needed the **existing provider-key id** spelled out. The wildcard belongs to a different field (`key_ids` in the governance block) and did not substitute for it. Only after that did inference run. |

The two are independent: refreshing the provider key fixed its reported status and
says nothing about the virtual key, and adding the provider-key id to the virtual
key did not touch the provider key's status. Neither finding required a gateway
change, and neither changed a default: the existing development provider kept its
own virtual key and its own limits throughout. Section 4's rules applied unchanged —
no key value, provider label, host address or port is recorded here.

## 6. Remaining questions

1. Which Bifrost version was measured, and does it still behave as section 2 says
   after an upgrade?
2. Does an upstream that emits reasoning reproduce the double alias through the
   normalising path, and does the client render it twice?
3. Can cost become meaningful for a logical model (a price override or a catalog
   entry), so a dollar budget means something instead of zero?
4. Does `<provider>/assistant` stay stable when a second provider or a routing rule
   is added, or does the client need to re-read `/v1/models`?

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
