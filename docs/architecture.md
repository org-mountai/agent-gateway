# Architecture

Status: proposed, 2026-11-30

## 1. Purpose

Agent Gateway makes an agent runtime look like an OpenAI Chat Completions
provider to a client. Unlike a normal model proxy, it allows the runtime to use
server-side context and tools while the client retains exclusive control of its
own native tools.

The design optimizes for replaceable parts:

```text
┌──────────────────────────────┐
│ Client                       │
│ conversation UI + agent loop │
│ native/device tools          │
└──────────────┬───────────────┘
               │ OpenAI Chat Completions
               ▼
┌──────────────────────────────┐
│ Gateway core                 │
│ validation + auth boundary   │
│ logical model registry       │
│ request/conversation mapping │
│ SSE + response encoding      │
│ cancellation + idempotency   │
└──────────────┬───────────────┘
               │ AgentRuntime interface
               ▼
┌──────────────────────────────┐
│ Runtime adapter              │
│ Pi first; DSH possible later │
│ server tools + prompt loading│
│ runtime session lifecycle    │
└──────────────┬───────────────┘
               │
               ▼
      configured model endpoint
```

The reference deployment adds a companion knowledge repository and an existing
task system outside this generic core. It does not merge either into the API
server.

## 2. Three distinct kinds of state

| State | Owner | May the gateway copy it? |
|---|---|---|
| Durable user knowledge and decisions | deployment's existing knowledge system | read current data through explicit tools/configuration; no second canonical copy |
| Operational tasks and ownership | deployment's existing task system | use its existing API; no parallel task/event framework |
| Model-facing conversation | client and selected runtime adapter | only as needed for continuity; retention is explicit |

A client may keep local memory, summaries and recent-conversation context. That
is node-local working state, not promoted to canonical knowledge merely because
the gateway is present.

There may be many client conversations, many runtime sessions and multiple
nodes. No single long-lived process represents the whole logical assistant.

## 3. Runtime interface

The core needs a small interface with semantics, not Pi-shaped HTTP payloads:

```ts
interface AgentRuntime {
  startConversation(input: ConversationStart): Promise<RuntimeConversation>;
  resumeConversation(reference: ConversationReference): Promise<RuntimeConversation>;
}

interface RuntimeConversation {
  run(input: RuntimeInput, signal: AbortSignal): AsyncIterable<RuntimeEvent>;
  dispose(): Promise<void>;
}

type RuntimeEvent =
  | { type: "text.delta"; text: string }
  | { type: "reasoning.delta"; text: string }
  | { type: "tool.call"; call: ClientToolCall }
  | { type: "server_tool.started"; callId: string; name: string }
  | { type: "server_tool.finished"; callId: string; name: string; isError: boolean }
  | { type: "usage"; usage: Usage }
  | { type: "completed"; finishReason: "stop" | "length" | "tool_calls" }
  | { type: "failed"; error: RuntimeFailure };
```

This is intentionally a draft. The executable fake runtime will refine the
smallest useful surface before the Pi adapter makes it concrete.

### Tool ownership

Tools are classified at registration time:

```text
server tool
  definition and executor registered in the runtime adapter
  may execute on the server under its policy

client tool
  definition originates from the client request
  executor belongs to the client
  MUST be returned as an OpenAI tool call
  MUST NOT be silently executed by a same-named server tool
```

A name collision is an error or a deterministic namespacing decision, never an
opportunity to guess. The initial adapter should preserve client tool names on
the wire and maintain an internal mapping if Pi requires distinct names.

## 4. How client tools work through Pi

Pi's documented SDK supports custom tools, session persistence and a blocking
`tool_call` event. A proposed client-tool bridge is:

1. Convert the request's client tool schemas into Pi custom tool definitions.
2. Let the model call one of those definitions.
3. Intercept the custom tool in Pi's `tool_call` hook.
4. Emit the call to the gateway response as `finish_reason=tool_calls`.
5. Suspend or dispose the in-process attempt without executing the client tool
   on the server.
6. On the next request, restore the server-side conversation and append the
   matching tool result.
7. Continue the agent loop with the same authorized server tools and the newly
   supplied client tool definitions.

The exact suspension mechanism is a **technical spike**, not a documented Pi
feature claim. It needs a test for one call, multiple calls, an empty call body,
abandonment and result correlation. If Pi cannot safely suspend an individual
custom tool, the adapter will control the lower-level model loop or use an
explicit pending-tool result protocol instead of pretending execution occurred.

### Conversation continuity choices

Two candidate mappings remain open until the spike:

| Option | Benefit | Cost/risk |
|---|---|---|
| Resume a Pi `SessionManager` per `conversation_id` | native history, compaction and event handling | must integrate a client-originated assistant tool call and its result without corrupting the active branch |
| Rebuild a Pi in-memory session from validated client history | stateless gateway and easy process restarts | conversion/compaction duplication; provider-specific thinking signatures and client filtering must be handled |

Do not select by convenience alone. The fake transcript and Pi spike must prove
correct replay. The API contract must not require a particular storage engine.

## 5. Current knowledge on every request

A model does not automatically know current server data because it is connected
to this gateway. The deployment adapter must provide:

1. a fresh system-prompt snapshot from explicitly selected instruction files;
2. dynamic request context such as time, device and conversation metadata;
3. narrowly scoped read/search tools for current details;
4. an explicit write/approval policy.

Prompt assembly must not read secrets implicitly. A version or source revision
can be reported in diagnostics without exposing file contents in logs.

## 6. Model and network routing

A logical model such as `assistant` resolves to a server-controlled runtime and
model policy. Clients cannot supply arbitrary provider names, upstream headers
or system-prompt overrides through standard request fields.

Preferred external path:

```text
Open Minis → Bifrost custom OpenAI provider → Agent Gateway
                                           → configured upstream LLM
```

Bifrost provides its existing virtual-key governance, budgets and routing. The
gateway still authenticates the Bifrost-to-gateway leg independently. A Bifrost
credential is not forwarded as a universal credential.

Direct fallback:

```text
Open Minis → private Tailnet address → Agent Gateway
                                      → configured upstream LLM
```

Tailscale restricts reachability but does not replace gateway authentication.
The first end-to-end test must establish whether the selected Bifrost version
preserves:

- SSE chunk ordering and cancellation;
- streamed tool-call fragments and IDs;
- non-streaming tool calls and `finish_reason`;
- `GET /v1/models`;
- request/response error semantics.

If not, the direct Tailnet path is the initial supported deployment rather than
an emulation layer inside the gateway.

## 7. Failure and recovery rules

- A request is not retried merely because a client reconnects; retries use a
  request/idempotency key and the recorded operation state.
- A client tool result without the matching pending call is rejected.
- An abandoned pending tool call remains resumable until the client explicitly
  starts a different branch or its retention expires.
- Two concurrent prompts for one conversation are serialized or rejected.
- Disconnect cancels server work unless the API explicitly supports durable
  background execution; background execution is not part of the first milestone.
- No invisible automatic replay of tools with external effects.
- Provider, adapter and client errors retain a useful class without leaking
  credentials, prompts or internal paths.

## 8. Decisions already made

1. Generic reusable core; no personal or customer configuration in the repo.
2. OpenAI Chat Completions is the first client protocol.
3. Pi is the first runtime adapter; DSH is a possible later adapter.
4. Client tools execute on the client.
5. Open Minis' own agent and memory workflows remain intact.
6. Existing knowledge and task systems remain canonical.
7. The first real client test uses one explicitly selected harmless tool.
8. Bifrost is preferred as the external gateway; direct Tailnet is a fallback.

## 9. Deliberately deferred

- Responses API, Anthropic and Gemini client-facing protocols.
- Autonomous server-side schedules and durable background work.
- Multi-user identity provider integration.
- Multiple simultaneous clients sharing a mutable task without ownership.
- Automatic migration or unification of client memory.
- Local model inference requirements; the runtime's model route is deployment
  configuration.
- General DSH support before the common runtime interface is exercised by Pi.
