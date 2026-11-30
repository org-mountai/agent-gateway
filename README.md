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

**Phase 1 and phase 2 complete; phase 3 not started.** A Node.js/TypeScript core
serves `GET /healthz`, `GET /v1/models` and `POST /v1/chat/completions` (JSON and
SSE). The default `npm start` still runs the deterministic fake runtime. A real
Pi runtime with native session persistence and compaction exists and is proven
against Pi's own faux upstream model.

Verified at the HTTP seam, without a real model: client tool suspension and
resume with the same tool-call id, streaming and non-streaming, cancellation,
step budget, server tools, native session resume after a gateway/runtime
restart, and compaction. **No request has been sent to a real provider yet.**

```sh
npm test             # 60 contract tests, node:test
npm run typecheck
```

A real upstream is composed explicitly, never by default:
`src/runtimes/pi-provider.ts` takes model id, base URL, credential, `storeDir` and
the system prompt as options (see `.env.example`). It performs no credential,
settings or catalog discovery. See [the architecture](docs/architecture.md),
[the implementation plan](docs/plan.md) and
[the implementation notes](docs/implementation-notes.md).

Not production ready: no multi-process coordination, no retention policy, and
in-memory idempotency records.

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
  testing.md        protocol tests and the first real-client rehearsal
  integrations/
    open-minis.md   observed CLI capabilities and explicit setup procedure
```

Implementation directories will be added with the first executable milestone;
there is no speculative package tree yet.

## License

MIT. See [LICENSE](LICENSE).
