# Agent Gateway

Expose an agent runtime through an OpenAI-compatible HTTP API while keeping
client-side tools on the client.

The project separates three responsibilities that are often accidentally mixed:

- **The gateway** owns the API contract, authentication boundaries, request
  correlation, streaming and conversation-to-runtime mapping.
- **An agent runtime** reasons, uses server-side capabilities and maintains its
  runtime session. The first planned adapter uses
  [Pi](https://github.com/earendil-works/pi); other runtimes can implement the
  same interface.
- **The client** keeps its native agent loop and executes device-local tools.
  Open Minis on iOS is the first target client, not a required dependency.

No vendor, user, host, directory layout or knowledge-base convention is part of
the gateway core. A deployment supplies those through configuration and plugins.

## Status

**Phases 1–4 complete, phases 3–4 for one real upstream only.** Phase 4 was
accepted in the real Open Minis client on both routes — directly and through
Bifrost — including conversation continuity, cancellation and reconnect. Phase 5
has its first real slice **accepted in a deployment**: a separate companion
service — its own unit, configuration and credential — with a server prompt from a
file, the whole subject-matter knowledge base as a read-only export (allowlisted
root, configured exclusions, per-turn result budget) and no shell, write or host
capability composed at all. The original phase-5 exit is **not** reached: there is
no write path, no host broker and no task owner, so no cross-node task with a
traceable owner can happen. A Node.js/TypeScript core serves `GET /healthz`,
`GET /v1/models` and `POST /v1/chat/completions` (JSON and SSE). The default
`npm start` still runs the deterministic fake runtime; a real model is composed only
with `AGENT_GATEWAY_RUNTIME=pi`.

Verified at the HTTP seam against Pi's own faux upstream model: client tool
suspension and resume with the same tool-call id, streaming and non-streaming,
cancellation, step budget, server tools, native session resume after a
gateway/runtime restart, and compaction. Verified once against a real model
(DeepSeek's direct OpenAI-compatible endpoint, text and one client-side tool
round trip, no external effects): JSON and SSE answers, a `device_time` call
suspended by one gateway process and resumed by the next one on the same
`storeDir`, history across turns, cancellation, idempotent replay and an
unknown-model refusal. No other provider and no proxy was involved.
Conversations and idempotency records live in one process; that is still not a
production service.

Phase 4 was measured with the real client on the direct Tailnet path: Open Minis
sent a plain text chat and then one device tool round trip to this service, ran
the read-only device query **locally on the phone**, and the model answered from
the returned value while stating that the query executed client-side. Three real
compatibility defects were found and fixed that way — the client's token-limit
field name, `stream_options`, and tool results arriving without a conversation
header (see [the API contract](docs/api-contract.md) and
[the Open Minis notes](docs/integrations/open-minis.md)).

The same conversation set then ran through a Bifrost custom OpenAI-base provider
in front of this gateway, with the client holding only a least-privilege virtual
key: text, streaming, `[DONE]`, usage, tool-call ids, the resume **without** a
conversation header, reopening the chat, repeated aborts and reconnect all
succeeded, and the normalised response shape was harmless for this client.
`reasoning_effort` stayed inert. Those GUI tests found two real defects, both fixed
and re-verified: text content parts in a resent transcript, and recovery of a turn
across a client or gateway restart. Still unexercised: reasoning aliases against an
upstream that actually emits reasoning. Bifrost's cost is unknown for a logical
model with no price, so rate limits — not budgets — are the enforced bound. See
[the Bifrost notes](docs/integrations/bifrost.md).

```sh
npm test             # 161 contract tests, node:test
npm run typecheck
```

A real upstream is composed explicitly, never by default:
`AGENT_GATEWAY_RUNTIME=pi` plus `src/runtimes/pi-provider.ts`, which takes model
id, base URL, credential, `storeDir` and the system prompt as options (see
`.env.example`). The prompt is either one inline line or a file read once at
startup — exactly one of the two. An optional read-only knowledge root adds two
server tools (`vault_read`, `vault_search`) behind a relative allowlist, an
optional relative deny list that wins over that allowlist, and a per-turn byte
budget for tool results; without those variables the composed runtime is
unchanged. Composition performs no credential, settings or catalog
discovery, never prints a value, and refuses to start if the gateway credential
equals the upstream key. See [the architecture](docs/architecture.md),
[the implementation plan](docs/plan.md) and
[the implementation notes](docs/implementation-notes.md).

Not production ready: no multi-process coordination, no retention policy, and
in-memory idempotency records.

**The read-only slice is measured, the rest is not.** Measured 2026-11-30, on both
routes, in the real client: the companion answered identity, current focus and
conversation continuity from its knowledge export, and a read-only device tool still
executed locally on the device ([verification](docs/testing.md#layer-5-real-companion-deployment-read-only),
[the plan](docs/plan.md#accepted-first-real-read-only-deployment-slice)). Not
measured, and not implemented: any write, any host action, any task ownership.

Open operational tasks, in the order they would matter:

1. **Refresh the knowledge export.** It is a snapshot, not a live checkout: no
   watcher, no reconciliation. Until that is scheduled and observed, answers can be
   stale while looking authoritative.
2. **Retention and deletion** for stored sessions and idempotency records; today
   they live until the process or the operator removes them.
3. **Multi-process coordination** and a durable idempotency store, before more than
   one replica is even considered.
4. **Write path, host broker and task owner** — the other half of the phase-5 exit.
   Deliberately absent; they would arrive through the existing review and approval
   paths, not as a shell.
5. **Unmeasured client surfaces**: reasoning aliases against an upstream that
   actually emits reasoning, and upstream error mapping, retries and cost through
   the proxy. The measured Bifrost build is still unnamed.
6. **Backup, restore and a rollback rehearsal** on the companion unit; today the
   rollback is "stop the new unit, use the direct route".

## Why not a plain LLM proxy?

A plain proxy forwards a request to a model. An agent gateway can additionally:

- load current server-side instructions and context;
- execute explicitly allowed server-side tools;
- delegate device-specific tool calls back to the originating client;
- resume the same runtime conversation after the client returns a tool result;
- apply its own authorization, cancellation and idempotency rules.

The gateway is **not** a second source of truth for user knowledge, tasks or
identity. Existing systems retain those responsibilities.

## High-level flow

```text
client agent loop
      │  POST /v1/chat/completions
      ▼
OpenAI-compatible gateway
      │
      ├── current server-side instructions and context
      ├── server-side tools ──► local execution
      └── client-side tools ──► streamed tool call
                                     │
                         client executes on its device
                                     │
                  tool result + conversation reference
                                     │
                                     └──────► next gateway request
```

The gateway must never silently execute a client-declared tool on the server.
If no delegation path exists, it returns the tool call to the client.

## Non-goals for the first milestone

- No shared global conversation or singleton agent identity.
- No generic remote shell or unauthenticated public listener.
- No automatic writes to a user's knowledge base or productive systems.
- No Minis code fork and no replacement of its memory workflow.
- No new task, event or knowledge-management system.
- No claim that an OpenAI-compatible route works behind a particular proxy
  before streaming and tool calls have been measured end to end.

## Planned public surface

- `GET /healthz` — liveness without sensitive state.
- `GET /v1/models` — explicitly configured logical models.
- `POST /v1/chat/completions` — non-streaming and SSE streaming responses.

The initial protocol target is **OpenAI Chat Completions**, including function
calling. OpenAI Responses and other client protocols are deliberately deferred.

See [API contract](docs/api-contract.md) for the proposed request metadata,
tool delegation and recovery semantics.

## Technology direction

The core and first adapter are planned in TypeScript on Node.js. Pi already
provides a documented TypeScript SDK with custom tools, explicit resource
loading, persistent or in-memory sessions, streaming events and tool hooks.
That is a smaller integration surface than repurposing a browser-oriented
agent server. A future DeepSeek Harness adapter remains possible.

The repository will keep contracts and fake-runtime tests independent of Pi so
that the protocol does not become an implementation detail of one runtime.

## Security and privacy

Agent Gateway is trusted server-side code. A deployment must explicitly define:

- which client credentials are accepted;
- which logical model and upstream provider each client may use;
- which server tools are available and which require approval;
- where conversation state is stored and how long it is retained;
- what request and response metadata may be logged.

API keys, provider credentials and message contents must never appear in the
repository. Prompt and message logging are disabled by default in the planned
reference deployment. Network reachability is not authorization.

## Repository map

```text
docs/
  architecture.md   responsibilities, runtime boundary and design decisions
  api-contract.md   proposed HTTP and client-tool contract
  plan.md           milestones, verification and deployment sequence
  implementation-notes.md  pinned versions, decisions, measured behavior
  testing.md        protocol tests and the phased verification layers
  deployment.md     development service runbook: systemd, store, retention
  integrations/
    open-minis.md   observed CLI capabilities and explicit setup procedure
    bifrost.md      proxy configuration, measured run and open gaps
src/
  composition.ts    development composition: fake by default, `pi` on request
  main.ts           entrypoint
  server.ts         HTTP routing, auth, request lifecycle, JSON/SSE dispatch
  runtime.ts        the AgentRuntime / RuntimeConversation boundary, server tool
                    contract and per-turn result budget
  bytes.ts          UTF-8 byte counting and code-point-safe truncation
  adapters/
    vault.ts        read-only knowledge root as two server tools, allowlist and
                    deny list by real path, no write and no shell capability
  runtimes/
    fake.ts         deterministic runtime, the executable protocol spec
    pi.ts           Pi adapter: native session per conversation, client-tool
                    suspension, server tools, compaction
    pi-provider.ts  explicit composition for a real OpenAI-chat endpoint
client/
  reference-client.ts  standalone client with its own tool loop, record, replay
tests/               contract tests at the HTTP seam, plus a faux upstream model
```

## License

MIT. See [LICENSE](LICENSE).
