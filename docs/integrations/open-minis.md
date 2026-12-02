# Open Minis integration notes

Status: read-only observation on Yazan's iPhone, 2026-11-30, plus the request
shapes the running gateway later received from that client the same day. No
secret value is recorded here.

These notes describe the first development client. Open Minis is not required
by the gateway core.

## Access and environment

- The phone is reachable from the development Mac with `ssh minis-phone`.
- The target is Open Minis' internal Alpine/iSH environment with `sshd` running
  while the app is available in the foreground.
- The environment exposes native Apple commands such as `apple-calendar`,
  `apple-device`, `apple-location` and others. Their presence is not approval to
  execute them.
- No standalone command named `minis` was found. The relevant existing tools
  are `minis-config`, `minis-sessions-cli` and `minis-model-use`.

## Configuration CLI

`minis-config` supports provider and model inspection and writes:

- `minis-config list-topics`
- `minis-config topic-help providers`
- `minis-config get providers`
- `minis-config add providers '<json>'`
- `minis-config set providers.<id>.<field> '<json>'`

Provider fields observed include custom base URL, `/v1` suffix behavior,
network route, enabled state and response idle timeout. Provider type and
credential type are read-only after creation. API keys are write-only; an
environment reference can be used at write time. Do not print existing secrets
or attempt to bypass that boundary.

**Every configuration write requires user confirmation in the app.** The CLI
can time out, be rejected or be denied. Configuration changes are logged and
selected fields are revertable. Therefore setup is a deliberate step with the
phone available, not an unattended server migration.

Retrying a write that timed out: a credential can be set on an existing provider
with a confirmed
`minis-config set providers.<id>.apiKey '<json-argument>'`, passing the value as
the JSON argument. An environment reference instead of a literal (the `$$ENV`
form) resolves against Open Minis' own environment store, not against the shell
that runs the SSH session, so exporting the value there does nothing. New
environment-store values cannot be written through `minis-config` at all. The
practical consequence for a first setup: either paste the credential as the JSON
argument with the confirmation prompt in view, or provision the environment store
through whatever path the app itself offers — and never echo the value back in a
terminal, a log or a report.

## Conversation CLI

`minis-sessions-cli` supports:

- listing/searching sessions and reading messages/tool activity;
- starting a new session with `minis-sessions-cli send "..."`;
- continuing with `--session <id>`;
- selecting a configured model or group with `--model <spec>`;
- polling with `status --id <session_id>`;
- opening the session in the GUI with `open <session_id>`.

`send` dispatches asynchronously and returns a running status. Tests must poll
for completion and use the returned session ID for follow-ups. Model selection
can target one test conversation without changing the default agent-loop model.

## Model-only CLI

`minis-model-use` can list models and invoke a configured model directly with
OpenAI-shaped input. It is useful for provider connectivity, but it is not a
replacement for the real Minis agent-loop/tool test. The actual acceptance test
uses `minis-sessions-cli` so native client tool execution and GUI behavior are
included.

## Setup sequence

Steps 1–7 were executed on 2026-11-30 for the direct private route; step 8 is
still open.

1. Implement and locally test the gateway.
2. Create a dedicated least-privilege credential outside the repository.
3. Review the exact Open Minis provider-add schema from the installed docs and
   CLI before issuing a write.
4. Add a disabled/non-default OpenAI-compatible provider with the direct
   private base URL; confirm it in the app.
5. Fetch only the configured logical model list.
6. Start an isolated test conversation using that model explicitly.
7. Test text, then one reviewed harmless native tool.
8. Done: repeated with Bifrost as the custom OpenAI provider route.
9. Keep the existing provider/default group untouched until the user accepts
   the result.

## Learnings from the first real round trip

Measured 2026-11-30 against the development service on the direct private route.
Recorded as behaviour, not as payloads: no message contents, device values,
session identifiers, credentials or addresses.

**Wire protocol.** Open Minis speaks OpenAI **Chat Completions** to this provider
path, streamed and non-streamed. Three things it sends were not obvious from the
protocol alone, and each one cost a real defect:

- the token cap arrives as `max_completion_tokens`, not `max_tokens` (both are
  now one field on the gateway side);
- streams are requested with `stream_options: {"include_usage": true}`, so the
  object has to be accepted rather than rejected as an unknown field;
- **no conversation header is sent.** A tool result therefore has to identify its
  conversation by the call id the gateway handed out; that is what the
  pending-call fallback in [the API contract](../api-contract.md) exists for.

`stream: true` behaviour, `role` ordering and the terminating `[DONE]` were
accepted unchanged, and no other request field needed translation.

**Tools.** Minis exposes device capabilities as client tools it executes itself.
The observed round trip used its generic `shell_execute` tool with a read-only
device query; Minis ran it **locally on the phone** and posted back the result.
This is a client tool by definition: the gateway forwarded the call and accepted
the result, and its server-tool machinery was not involved. Any later server-side
tool must stay explicitly configured and separately approved — a client tool name
is never an instruction to execute something server-side.

**Model selection from the CLI.** `minis-sessions-cli --model` takes a spec, not a
bare model name. The form that reached this gateway was
`entry:<providerUUID>/assistant`: the provider entry's own identifier, then the
logical model id the gateway exposes. A bare logical model name may select a
different provider, so the entry-qualified spec is the safe choice when a
conversation must be pinned to this gateway.

## Content parts after an abort

Measured 2026-11-30 from the GUI and from the client's source
(`src/ios/Providers/OpenAI/OpenAIAgentProvider.swift`, read on 2026-11-30; no
device access). Aborting a chat and then sending a follow-up prompt produced

```text
400 messages[6].content uses content parts (images/audio); only plain text is supported.
```

with no image anywhere in the conversation. The cause is in the client, and the
gateway was the one refusing a legitimate text shape:

- `content` is sent as an **array** as soon as one message carries more than one
  part, and one part is enough to trigger it — no attachment required. The
  `convertMessagesChatCompletions` builder joins a single text part into a string
  and otherwise emits `[{"type":"text","text":…}, {…}]`, in message order.
- The comment at that site names the trigger: text that shares a message with tool
  results (a compaction summary after the anchor, a reminder) used to be dropped
  from the request. It is now sent as a `user` message with several text blocks —
  which is exactly the state an aborted turn leaves behind.
- `tool` results and `assistant` messages with `tool_calls` carry a plain string;
  image parts appear only as `{"type":"image_url"}` and only when the selected
  model declares image input.

The gateway now joins text parts in order and still refuses every non-text part.
Image input is not enabled by this and must not be inferred from it.

## Tool-call id rewriting

Measured 2026-11-30, from a second abort and the client's source
(`globallyDedupeToolCallIds`): Open Minis renames a historical tool-call id when
it would collide with an older one in the same conversation, and it rewrites both
halves of the pair — the `tool_calls[].id` in the assistant message and the
`tool_call_id` of the result. `raw` becomes `raw-2`.

Consequences for a gateway that sees the full transcript on every request:

- an older `role: "tool"` result can no longer match the id this gateway issued
  at the time, so comparing *all* results in the transcript against the open call
  set rejects a perfectly valid request with `409 tool_result_mismatch`;
- the rewritten ids are stable inside the client's own transcript, so they are
  consistent history — just not ids the gateway ever handed out.

The gateway therefore validates only the trailing block of tool results, which is
the only part that answers the current turn. History stays history.

## Restart and reconnect

Second measured case, same day: the client (or the gateway) restarted between the
tool call and its result, and the follow-up answered
`409 … no pending`. Nothing was wrong with the conversation — the gateway's
fallback only searched process memory. The Pi adapter now records the conversation's
scope in its routing metadata, so the same header-less result is matched to exactly
one conversation after a restart; the scope still comes first, and an ambiguous or
unknown call set stays `409`. Reopening a conversation after restarting the client
already worked before that change.

## GUI acceptance

Final acceptance run, 2026-11-30, in the real client rather than through its CLI.
Recorded as behaviour only: no conversation contents, device values, session
identifiers or credentials.

Green in the GUI, on the direct route and through Bifrost:

- **reopen** — leaving a conversation and opening it again continues it instead of
  branching;
- **abort** — cancelling a streamed answer leaves the conversation usable, including
  repeated aborts inside the same conversation;
- **reconnect** — after the client or the gateway restarted, the waiting tool result
  still resumed the conversation;
- **tool round trip** — the device tool ran on the phone and its result came back
  through the proxy.

Two defects were exposed by these tests and are fixed and re-verified: a resent
transcript arrived with text content parts and was refused
([details](#content-parts-after-an-abort)), and a tool result arriving after a
restart could not be attributed to a conversation
([details](#restart-and-reconnect)). The client's own agent loop, memory and
device execution were untouched throughout.

## Native full-agent canary

Measured once, on the direct private route, against a **native full-agent
deployment**: the gateway ran the deployment's own agent as the same normal user
who owns the working copy and its Pi configuration, with that live checkout as
`cwd`, its own listener, credential and store, beside the read-only companion and
without changing any productive default. A real hosted model answered; no proxy was
involved. This was the first time a client reached the deployment's actual agent
rather than a read-only export.

Recorded as behaviour, not as payloads: no host names, addresses, ports,
credentials, provider or model labels, conversation or session identifiers, message
contents or device values.

Green through a dedicated provider entry and one test conversation:

- identity, server and vault context answered from the **live checkout** — the
  current focus file was read out of the working copy;
- exactly one agreed harmless read-only server command,
  `git status --short --branch`, executed by the agent in that checkout, with its
  output as the answer;
- non-streamed and streamed text from the real model, terminating in one `[DONE]`;
- a native client tool call, suspended by the gateway, executed **on the device**,
  and resumed with the real result, in that same chat;
- conversation continuity across turns in that chat.

Not exercised in this run, and therefore not claimed: reopening the chat after
leaving it, and any restart of the client. Restart recovery for that mode was
checked as a host-direct runtime test against the running gateway, not through the
GUI.

Not measured here: any Bifrost/proxy route for this mode, any write to the working
copy beyond the read-only command, any other host action, and anything about cost,
latency as a claim, or production readiness.

### Backtick commands are not a tool round trip

A finding about this client, not about the gateway: text of the form
`` `some command` `` in the user prompt can be interpolated and executed
**locally by the app on the device** before the request is even sent. The command
then really ran — just never through the gateway and never as a model tool call.
The model only sees the substituted result as ordinary text, so there is no
`tool_use`, the gateway forwards nothing, and no server-mediated round trip
happened. Writing the instruction unescaped (without the backtick form) produced a
real call.

Consequences when testing this client against a gateway:

- the server cannot tell whether the app already substituted and ran something
  before the request, so neither an answer that *mentions* a command nor a command
  whose effect is visible proves a gateway round trip;
- the evidence for a real round trip is the visible `tool_use` followed by a
  `tool_result` for that call id, plus the gateway's own record of the forwarded
  call and the resumed turn;
- for a test that must exercise the server-side agent, phrase the instruction so the
  client sees the command as ordinary text, and keep it to one agreed read-only
  command.

## Reasoning effort

Measured against the client's own source (`OpenMinis/OpenMinis`, read 2026-11-30;
no device access) after the gateway answered a real request with
`400 Field "reasoning_effort" is not supported`.

- On a custom OpenAI-compatible provider (Chat Completions, the path this
  gateway is configured on) the client's last-resort rule
  `openai-compatible-default` writes the **root** field `reasoning_effort`.
- It is written only while the session's thinking level is enabled. With the
  level off, the custom-provider case omits the field entirely — it never sends
  `"none"`. The app's own default is off (`group.defaultThinkingLevel ?? .off`),
  so a request that carries the field means a stored level: a group default or a
  per-chat choice. The two are indistinguishable on the wire.
- Values are `low`, `medium`, `high`, `xhigh`, and `max` (`max` and the
  client-side "ultra" toggle both spell `"max"`). The offered ceiling for a model
  the client's catalog does not know is `xhigh`, so `max` appears only when a
  ceiling rule raises it. `minimal` is never sent.
- The client treats a custom base URL as "may reason" even when the catalog says
  otherwise, because a relay's `/v1/models` routinely carries no capability
  metadata. That is why the field arrived here at all: this gateway publishes no
  capability hints.
- Model ids containing `deepseek`, `glm`, `kimi` or `minimax` with no declared
  tiers get no field at all; the logical id `assistant` is not one of them.

The gateway therefore accepts the field as a preference and keeps the
server-owned default authoritative — see
[the API contract](../api-contract.md#reasoning-effort) and
[implementation notes](../implementation-notes.md#wire-deviations-from-openai-on-purpose).
It is a live compatibility surface: a client update could change the emitted
value set, so the accepted set is Pi's, not a guess about the client.

## Conversation identity: observed, and answered

Open Minis does not send `X-Agent-Conversation-Id` through this provider path.
The gateway saw two requests of one Minis conversation arrive without the header,
the second carrying the `tool` message for a call the gateway had handed out in
the first. The header-based mapping therefore never engages, and before the
fallback existed that second request failed with `409 tool_result_mismatch`.

Observed shape of one round trip:

- turn 1 — user turn, no conversation header; the gateway returns one client tool
  call (`shell_execute`, id `call_00_…`);
- turn 2 — the same transcript plus `role: "tool"` with exactly that call id, and
  still no header.

`shell_execute` is a client tool, not a server tool: Minis ran
`apple-device info --compact` locally on the device. The gateway only forwarded
the call and accepted the result; nothing executed server-side.

Implemented fallback — the contract is in [the API contract](../api-contract.md):
with no header, the gateway resumes the single conversation of the same
authenticated principal and logical model whose pending call set is identical, and
refuses zero or several matches instead of guessing. The response then reports the
matched conversation id, so a client could echo it in later requests.

Security boundary: the call id is a locator inside a principal's own namespace,
never a credential. The bearer token is verified first, and candidates are filtered
by principal and logical model before any call id is compared.

Two limits remain, both by design rather than oversight:

- The fallback only sees conversations the running process holds in memory, so
  after a restart it applies once that conversation has been reopened by its
  explicit id.
- Two conversations waiting for the very same provider-assigned call id are
  indistinguishable; the gateway returns `409 ambiguous_tool_result` rather than
  picking one.

A stable client-sent conversation id remains the better long-term contract; the
fallback exists so a real client without one is not forced into two native
branches, not as a replacement for the header.

## Companion deployment on both routes, measured 2026-11-30

A second, separate gateway installation — its own service, configuration and
credential — was measured with this client as a companion deployment: a
server-owned prompt from a file, the whole subject-matter knowledge base exposed
read-only, and no shell, no write tool and no host capability composed at all. Only
`vault_read` and `vault_search` existed as server tools.

Green on the **direct route** and then on the **proxy route**, the latter with its
own custom provider and its own separate virtual key, without touching any existing
provider entry or client default:

- identity and current focus were answered from the knowledge export;
- the conversation stayed continuous across turns;
- the read-only tools returned real stored content, and the client rendered it as
  an ordinary tool result;
- one read-only device tool executed **locally on the device**, with the model
  stating that the query ran client-side — the client-side tool boundary is
  unchanged by a server-side knowledge root;
- model discovery and text, including through the proxy, behaved as in the earlier
  runs.

Deliberately not claimed by this run, and not a property of the client either way:
no write action, no host operation, no cross-node task with a traceable owner, and
no automatic update of the exported knowledge — the deployment reads a snapshot.
Recorded without provider or key labels, host addresses, ports, conversation or
session identifiers, message contents or device values.

## Client behavior to preserve

Open Minis owns its normal agent loop, conversation persistence, recent-chat
summaries and memory tool. These remain local working workflows. The gateway
must not ask the client to disable them to create an illusion of one global
agent session.
