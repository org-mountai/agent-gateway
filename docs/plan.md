# Implementation plan

Status: phase 0 complete, phase 1 implemented (protocol harness), phase 2
implemented and proven against a fake upstream model, phase 3 executed once for
one real upstream in a local development environment, and **phase 4 fully
accepted** with the real Open Minis client on both routes — direct and through
Bifrost — including continuity, cancellation and reconnect. Phase 5 has its
**first real slice accepted**, 2026-11-30: a separate companion deployment that
answers from a read-only export of the whole knowledge base, measured on both
routes. The
original phase-5 exit — one explicitly approved cross-node task with a traceable
owner — is **not** reached and is not claimed; see
[the accepted slice](#accepted-first-real-read-only-deployment-slice).

## Guiding constraint

Prove the difficult boundary—**server-side reasoning with client-side tool
execution**—before building a broad agent platform. Each phase has a visible
acceptance result and can stop without leaving a half-migrated client setup.

## Phase 0 — repository and observed client facts

- [x] Public generic repository, MIT license and no personal configuration.
- [x] Architecture, proposed API contract and phased verification documented.
- [x] Open Minis iOS access and CLI capabilities inspected read-only.
- [x] Choose the actual runtime package versions in the implementation commit.
- [x] Confirm repository packaging/tooling through installed dependencies rather
      than assuming a preferred package manager is available.

**Exit:** the design is reviewable and the client test procedure is concrete.

## Phase 1 — protocol harness without an LLM

Build the smallest Node.js/TypeScript server and a deterministic fake runtime.
Use the Node test runner and installed dependencies selected during this phase.

Deliverables:

- `GET /healthz` and a configured `GET /v1/models`;
- `POST /v1/chat/completions` with JSON and SSE responses;
- a small `AgentRuntime` interface;
- request validation and safe errors;
- conversation/request identifiers;
- fake client-tool call and result-resume scenarios;
- cancellation, duplicate-request and concurrent-conversation tests;
- a standalone reference client that records and replays transcripts.

No Pi dependency is necessary to test the core. No real provider key is used.

**Exit:** all local contract tests pass, including streamed client tool calls.
The test suite documents unsupported behavior rather than silently accepting it.

Implemented; see [implementation-notes.md](implementation-notes.md) for pinned
versions, decisions and deliberate wire deviations.

## Phase 2 — Pi adapter spike

Create a dedicated adapter package with a pinned Pi SDK version and an isolated
agent directory. Reuse Pi's documented session, resource and tool mechanisms;
do not fork Pi and do not run its browser/TUI server.

Status: implemented (`src/runtimes/pi.ts`). Every listed proof runs against Pi's
official `fauxProvider` in `tests/pi-adapter.test.ts` and `tests/pi-http.test.ts`;
a real provider has not been contacted. The native session path was chosen over
rebuilding from the client transcript, because it is the only way provider replay
metadata and a pending tool-call id survive a gateway restart. Compaction is
driven by Pi's exported `compact`/`findCutPoint`/`shouldCompact` primitives.

Exit note: the fake-upstream transcript is proven end to end. The remaining
phase-2 risk is a real provider's tolerance for the resumed history, which is
phase 3 work, not a spike gap.

Prove in order:

1. fresh system prompt plus dynamic request context;
2. ordinary text streaming;
3. a custom server tool;
4. interception of a custom client tool without server execution;
5. correct persistence/replay of that call and its client-provided result;
6. resume after an adapter process restart;
7. compaction and context overflow behavior.

**Exit:** a fake upstream model drives the same transcript through Pi and the
adapter. Any unsupported Pi boundary is documented and resolved before using a
real client. **Reached** for the fake upstream; the provider handshake belongs to
phase 3.

## Phase 3 — real model, no external effects

Status: implemented and verified for one upstream (DeepSeek direct, model id
`deepseek-chat`) on loopback with a fresh `/tmp` session store, 2026-11-30. The
composition is `src/composition.ts` behind `AGENT_GATEWAY_RUNTIME=pi`; the
default remains the fake runtime. Verified: JSON and SSE text, one client-side
`device_time` round trip with a fixed value, resume of that call after a real
gateway restart on the same `storeDir`, history across two turns, cancellation,
idempotent replay with a conflicting reuse, and an unknown-model refusal. No
server tool with external effect was offered and no client configuration was
changed.

Two defects found by that run were fixed: streamed responses never carried
`usage`, and cache-hit prompt tokens were subtracted from `prompt_tokens`. See
[implementation notes](implementation-notes.md#phase-3-one-real-upstream-no-external-effects).

Exit note: the remaining phase-3 gaps are provider coverage (one endpoint
measured), cost reporting (no price table) and multi-process durability, none of
which block phase 4.

Verify:

- plain response and streamed response;
- one harmless client tool round trip using the standalone reference client;
- timeout, disconnect, provider error and idempotent retry;
- token usage, latency and cost visibility;
- no secrets in logs or repository.

**Exit:** protocol and runtime are green with a real model but no changes to a
user's normal client defaults.

## Phase 4 — one real Open Minis conversation

Prerequisites:

- explicit approval for a new provider/model entry in Open Minis;
- a dedicated, least-privilege gateway credential;
- an isolated test conversation, not a global default switch;
- one chosen read-only/harmless device tool;
- a known-good previous provider remains available.

Use Open Minis' built-in `minis-config` for configuration. Every write presents
its normal in-app confirmation. Use `minis-sessions-cli send --model ...` so the
test appears as an ordinary Minis GUI conversation.

Verify:

1. direct Tailnet route first if the external proxy is not yet configured;
2. text answer with current server-side context;
3. selected iOS tool call executes locally and its result returns correctly;
4. session continuity after leaving/reopening the chat;
5. user cancellation and offline/reconnect behavior;
6. Bifrost custom-provider route, then repeat streaming and tool tests.

**Exit on the direct route: reached, 2026-11-30.** The real client sent a text
chat and one read-only device tool round trip over the private Tailnet address;
the client executed the tool locally, the model answered from the returned value
and stated that it ran client-side. The provider entry stayed one isolated,
non-default configuration and no other model default changed. The run also
produced the three real compatibility fixes recorded in
[the API contract](api-contract.md) and
[the Open Minis notes](integrations/open-minis.md).

**Item 6, the proxy exit, is reached — measured 2026-11-30.** A custom
OpenAI-base provider in Bifrost sat in front of this service, the client held only
a least-privilege virtual key, and a real conversation answered text and executed
one device tool round trip through it. Streaming, `[DONE]`, usage, tool-call ids
and the resume without a conversation header survived; Bifrost's normalised
response shape was harmless for this client; `reasoning_effort` stayed inert. No
gateway change was needed, and Bifrost's cost is unknown for a logical model with
no price, so rate limits rather than budgets are the enforced bound. Bifrost was
administered through its own surface; the deployed version was not recorded. The
configuration, the no-transparency finding, the measured results and the open gaps
are in [the Bifrost notes](integrations/bifrost.md).

**Items 4 and 5 are reached as well — GUI acceptance, 2026-11-30.** Reopening a
conversation, cancellation (including repeated aborts inside one conversation) and
reconnect all succeeded in the real client, and the tool round trip was repeated
through the proxy after the two defects those tests exposed were fixed (text
content parts, and recovery of a turn across a client or gateway restart). Phase 4
is therefore accepted on both routes.

Not claimed by this exit, and deliberately left as verification work rather than a
phase blocker:

- reasoning aliases against an upstream that actually emits reasoning — the one
  known client regression the proxy path could still trigger;
- `model_retrieve`, upstream error mapping, retry behaviour and cost through the
  proxy — see [the Bifrost notes](integrations/bifrost.md#53-not-measured).

## Phase 5 — companion deployment adapter

Only after the generic protocol is proven, configure the actual companion:

- server-owned prompt from the current curated instruction entry;
- read-only knowledge search/read tools initially;
- existing operational task system, without a second event/task store;
- explicit node identity and one-owner-per-task rule;
- existing provider and data-zone permissions unchanged;
- companion writes only through their existing review and approval paths.

Minis memory remains local working context and keeps its existing one-way
publish/review flow. No global automatic memory merge.

**Exit:** the deployment can answer from current canonical knowledge and perform
one explicitly approved cross-node task with a traceable owner.

### Progress, first code slice (2026-11-30)

Generic, deployment-neutral, and merged only with a green suite — no deployment,
no host access and no client configuration were touched:

- **Prompt from a file.** `AGENT_GATEWAY_SYSTEM_PROMPT_FILE` as the alternative to
  the single-line `PI_SYSTEM_PROMPT`; exactly one of the two, read once at startup,
  64 KiB cap, no reload, no path or content in errors.
- **Read-only knowledge root.** `AGENT_GATEWAY_VAULT_ROOT` plus
  `AGENT_GATEWAY_VAULT_ALLOW` compose `vault_read` and `vault_search` from
  `src/adapters/vault.ts`. Allowlist by `realpath`, no write and no shell imports,
  literal case-insensitive search, bounded by files, hits, time and bytes.
- **Deny list inside the allowlist.** `AGENT_GATEWAY_VAULT_DENY` is the generic
  exclusion a whole-root allowlist needs. It is realpath-resolved at startup like
  the allowlist, matched by path segment, wins over any allow entry, and is not
  reachable through a symlink alias. It carries no name of its own: no host path,
  no vault path and no secret name is written into the repository, the tests or
  the docs. `vault_read` refuses a denied path; `vault_search` prunes the subtree
  before walking it.
- **Per-turn result budget.** 64 KiB by default when the vault is enabled, 32 KiB
  per read; created per turn so concurrent conversations cannot spend each other's
  allowance, with an explicit marker instead of silent loss.
- **Reserved tool names.** A client tool colliding with a server tool is a
  `400 tool_name_conflict` before the runtime starts, not a `500` from inside it.
- **Unmarked territory in that slice.** No task system, no node identity, no write
  path, no memory merge, no deployment run. The previous Minis provider and the
  development unit were unchanged, and a separate service, config and credential
  for the companion remained a later step.

That slice was merged unmeasured, against temp directories only. The deployment run
that followed it is recorded next — it is evidence for the read-only half of the
phase, and for nothing else.

### Accepted: first real read-only deployment slice

Measured and accepted on 2026-11-30, on the code at `e38c3f1` (161 contract
tests). This is a **deployment of the code above**, not new code:

- **A separate companion service.** Its own unit, configuration, store directory
  and credential, next to the existing development service instead of replacing
  it. Existing services, their defaults and the client's previous provider entry
  are unchanged — nothing was switched globally, and the direct route stays
  available as the rollback.
- **Prompt from a file**, so the server-owned policy is one curated text the
  operator maintains rather than a line in a unit file.
- **The whole subject-matter knowledge base as a read-only export**, with the root
  itself allowlisted and an explicit, deployment-configured exclusion list for
  everything that is not subject matter. Both lists are resolved and validated at
  startup; the exclusion wins over the allowlist.
- **Two read-only tools only.** `vault_read` and `vault_search` are the only server
  capabilities composed. There is no shell, no write tool and no host capability,
  so a model that asks for one has nothing to call.
- **Measured in the real client on both routes**: identity, current focus and
  conversation continuity answered from that export, and one read-only device tool
  still executed **locally on the client**. The direct route was measured first;
  the proxy route was measured with its own separate custom provider and its own
  separate virtual key, and no existing Bifrost object was changed.

Explicitly **not** reached, and therefore not claimed as the phase-5 exit:

- **no write path** — the companion cannot change the knowledge base, a task
  system or anything on a host; writes stay with the existing review and approval
  paths, unimplemented here;
- **no host broker and no node identity** — nothing like "run this on node X"
  exists;
- **no task store, no task owner and no one-owner-per-task rule**, hence no
  explicitly approved cross-node task with a traceable owner;
- **no automatic reconciliation** — the export is a *snapshot*. Answers reflect
  the last export, not a live checkout, so refreshing it is an operator duty and
  staleness between two exports is expected rather than a defect;
- **no memory merge and no second event or task store.**

The exit criterion — "answer from current canonical knowledge and perform one
explicitly approved cross-node task with a traceable owner" — is therefore half
met: the read-only half is measured in a real deployment, the task half has not
started. The open operational duties are listed in
[the deployment runbook](deployment.md#a-second-separate-installation-for-a-companion)
and, in short, in [the README](../README.md#status).

## Later, only with measured need

- DSH adapter using the same protocol tests;
- additional harmless device tools and scoped write actions;
- durable background jobs and delivery after client disconnect;
- other client protocols and multi-user authentication;
- high-availability conversation storage and horizontal scaling.

## Operational deployment checklist

This is intentionally not automated before the protocol works:

- dedicated service user and isolated runtime home;
- bind to loopback or a concrete private interface, not an open wildcard;
- private route and independent service authentication;
- explicit allowlists for logical models and server tools;
- request/concurrency/step budgets;
- no raw prompts, tool outputs or authorization headers in normal logs;
- session retention and deletion policy;
- health check and restart behavior;
- backup/restore only for state declared durable;
- rollback to the existing Minis provider without data migration.
