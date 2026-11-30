# Open Minis integration notes

Status: read-only observation on Yazan's iPhone, 2026-11-30. No configuration
was changed and no model request was sent.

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

## Proposed setup sequence

Not executed yet:

1. Implement and locally test the gateway.
2. Create a dedicated least-privilege credential outside the repository.
3. Review the exact Open Minis provider-add schema from the installed docs and
   CLI before issuing a write.
4. Add a disabled/non-default OpenAI-compatible provider with the direct
   private base URL; confirm it in the app.
5. Fetch only the configured logical model list.
6. Start an isolated test conversation using that model explicitly.
7. Test text, then one reviewed harmless native tool.
8. If desired, repeat with Bifrost as the custom OpenAI provider route.
9. Keep the existing provider/default group untouched until the user accepts
   the result.

## Client behavior to preserve

Open Minis owns its normal agent loop, conversation persistence, recent-chat
summaries and memory tool. These remain local working workflows. The gateway
must not ask the client to disable them to create an illusion of one global
agent session.

## Open observation, not yet tested

Whether Minis can send a stable custom conversation ID/header through its
normal provider configuration is not established. Phase 1 should support and
test the proposed header; Phase 4 must inspect actual requests. If unavailable,
conversation mapping will use a documented request-history strategy or a small
upstream Open Minis improvement rather than silently mixing conversations.
