# Deployment runbook — development service

Status: **runbook for a single development instance, exercised once.** The unit
below was started once as a systemd service on a Debian host (2026-11-30), bound
to a private Tailnet address, with Node.js 24 installed in isolation for this
service; `GET /healthz` answered and the authenticated model read worked. A
successful start on one host is not a production validation: no load, restart,
update or rollback was exercised there, and no other distribution or systemd
version was tried.

This document describes one non-production deployment of the current code: one
host, one systemd unit, one unprivileged user, one process. It is the direct
Tailnet path from [the architecture](architecture.md#6-model-and-network-routing).
It is **not** a production deployment recipe and makes no production claim:
there is no multi-process coordination, no retention policy, no durable
idempotency store, no metrics or readiness signal beyond liveness, and no
horizontal scaling story. See the gaps listed in
[implementation-notes](implementation-notes.md).

Two distinguishable stages, do not conflate them:

| Stage | Path | Covered here |
|---|---|---|
| Development service | client → private Tailnet address → gateway | yes |
| Bifrost in front | client → Bifrost custom provider → gateway | measured once, 2026-11-30: text and one device tool round trip; see [the Bifrost notes](integrations/bifrost.md) |

Bifrost, if used, adds virtual-key governance and routing in front of this
service. It does not change this unit, and the gateway still authenticates the
Bifrost-to-gateway leg with its own dedicated credential. Nothing in this runbook
presumes a proxy; when one was measured, no value in this unit changed
([Bifrost notes](integrations/bifrost.md)).

## Configuration facts fixed by the code

Verified against `src/composition.ts`, `src/main.ts` and
`src/runtimes/pi-provider.ts`. Every value comes from the environment; nothing is
read from a config file, a settings directory or a provider catalog, and no error
message or log line ever contains a value.

| Variable | Required | Meaning |
|---|---|---|
| `AGENT_GATEWAY_RUNTIME` | no | `fake` (default) or `pi`. Only `pi` reaches a real model. |
| `AGENT_GATEWAY_TOKEN` | yes | Dedicated client credential. Must differ from `PI_API_KEY` or startup fails. |
| `AGENT_GATEWAY_MODELS` | no | Comma-separated logical model ids, default `assistant`. |
| `AGENT_GATEWAY_PRINCIPAL_ID` | no | Internal principal id, default `local`. |
| `AGENT_GATEWAY_HOST` | no | Bind address, default `127.0.0.1`. |
| `AGENT_GATEWAY_PORT` | no | Bind port, default `8787`. |
| `PI_MODEL_ID`, `PI_BASE_URL`, `PI_API_KEY`, `PI_STORE_DIR`, `PI_SYSTEM_PROMPT` | with `pi` | The five provider values with no default. |
| `PI_PROVIDER`, `PI_CONTEXT_WINDOW`, `PI_MAX_TOKENS`, `PI_MAX_STEPS` | no | Optional provider overrides. |

Model ids and the principal id must match `[A-Za-z0-9._-]+`; they become part of
conversation keys.

## Single instance only

Multi-process operation is unsupported. Two facts force this:

- the conversation registry and the idempotency records live in one process;
- two processes on one `storeDir` would append to the same native session files
  and corrupt them.

Do not run a second replica, share the listening socket between units, or let a
supervisor restart the service while an old process is still alive. A second
instance fails to bind the same address and port; with `Restart=on-failure` that
becomes a restart loop, so check for a stray foreground process before concluding
the unit itself is broken.

## Prerequisites

- Node.js **>= 24** (see `engines` in `package.json`), addressed by absolute path.
  The code runs `.ts` files directly through Node's type stripping; there is no
  build step and no `dist/`.
- A dedicated unprivileged system user. It needs read access to the repository and
  `node_modules`, and write access to exactly one directory: the store.
- `npm ci` run once as part of the update procedure — the runtime entrypoint is
  `src/main.ts` with installed dependencies, not a bundler artifact.
- A store directory outside the repository, owned by the service user, mode
  `0700`.

Resolve the interpreter path on the target host with `command -v node` and use
that absolute path in the unit. A version-manager install that lives under a home
directory conflicts with `ProtectHome=true` below — one of them has to move.

## Environment file

One file, mode `0600`, never in the repository (`.env` is gitignored anyway; the
unit does not read it). systemd reads `EnvironmentFile=` itself, before dropping
privileges, so the file can be `root:root 0600` and the service user cannot read
it. That is the preferred layout: only PID1 sees the credentials.

Names only, no values:

```sh
# /etc/agent-gateway/gateway.env   (root:root, 0600)
AGENT_GATEWAY_RUNTIME=pi
AGENT_GATEWAY_HOST=<private-tailnet-ipv4>
AGENT_GATEWAY_PORT=<port>
AGENT_GATEWAY_MODELS=<logical-model-id>
AGENT_GATEWAY_TOKEN=<dedicated-gateway-credential>

PI_MODEL_ID=<upstream-model-id>
PI_BASE_URL=<openai-compatible-base-url>
PI_API_KEY=<upstream-credential>
PI_STORE_DIR=<absolute-store-dir>
PI_SYSTEM_PROMPT=<single-line-server-owned-policy>
```

Two format constraints matter operationally:

- **No shell semantics.** No `$VAR` expansion, no command substitution. Quote
  values that contain spaces.
- **Single line values only.** A newline terminates a variable, so the system
  prompt must be one line and cannot contain real newlines. The current entrypoint
  has no file-based alternative for it; a multi-paragraph policy is a known
  limitation of this configuration surface, not something to work around with
  escapism the process does not interpret.

`AGENT_GATEWAY_HOST` is a literal private address here, not `0.0.0.0`. A wildcard
bind listens on every interface the host has, including any public one; the
gateway is trusted server-side code and network reachability is not
authorization. Binding a specific address also means the address must exist when
the process starts, otherwise startup fails with `EADDRNOTAVAIL` — see the unit
ordering below.

## Unit template

Placeholders are intentional. Read the tradeoffs in the next section before
copying anything.

```ini
# /etc/systemd/system/agent-gateway.service
[Unit]
Description=Agent Gateway (development service)
# The bound address must exist before startup; adjust the tailnet client unit name.
Wants=network-online.target
After=network-online.target tailscaled.service

[Service]
Type=simple
User=<service-user>
Group=<service-user>
WorkingDirectory=<absolute-repo-path>

# systemd reads this file as PID1, so it may be root:root 0600.
EnvironmentFile=/etc/agent-gateway/gateway.env

# Absolute interpreter path: the unit's PATH is not the login shell's.
# Call the entrypoint directly instead of through `npm start`, so there is no
# npm parent process between the unit and the server.
ExecStart=<absolute-path-to-node> <absolute-repo-path>/src/main.ts

# The server closes its listener, drops open connections and exits 0 on SIGTERM.
KillSignal=SIGTERM
TimeoutStopSec=15

Restart=on-failure
RestartSec=5

# --- hardening: see the tradeoffs below before enabling ---------------
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
# The only writable path. Must equal PI_STORE_DIR.
ReadWritePaths=<absolute-store-dir>
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077
# Deliberately not set: MemoryDenyWriteExecute (V8 needs writable+executable
# pages) and ProtectHome (see below).
# Optional, must be tested: RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
# AF_NETLINK, and SystemCallFilter=@system-service.

[Install]
WantedBy=multi-user.target
```

Hardening tradeoffs, stated rather than assumed:

- **`ProtectSystem=strict`** makes the whole filesystem hierarchy read-only apart
  from `/dev`, `/proc` and `/sys`. Without `ReadWritePaths=<store-dir>` the process
  starts and then fails on its first session write, or fails at startup on
  `mkdir`. If `PI_STORE_DIR` and `ReadWritePaths` disagree, this is the failure
  you get.
- **`ProtectHome=true`** hides `/home`, `/root` and `/run/user`. Enable it only if
  the store directory and the Node interpreter are both outside those trees.
  Enabling it with a repository or interpreter under `/home` yields a start
  failure that looks like a permissions problem on the code, not on the config.
  The safe default in this template is to leave it off and document why, rather
  than to copy it from somewhere.
- **`StateDirectory=`** is the tempting alternative to a hand-made store path: it
  creates and owns the directory and is normally writable despite
  `ProtectSystem=strict`. That behaviour varies across systemd versions, and the
  resulting ownership model is implicit. This runbook uses an explicit path plus
  `ReadWritePaths` because both can be checked on the target host.
- **`PrivateTmp=true`** gives the unit a private `/tmp`. If `PI_STORE_DIR` points
  into `/tmp`, the store is private and vanishes per invocation. Do not.
- **`RestrictAddressFamilies`** must keep `AF_UNIX` and usually `AF_NETLINK` for
  the resolver, or `PI_BASE_URL` hostnames stop resolving.
- **`SystemCallFilter=@system-service`** is plausible for this workload but
  unverified here; run the smoke checks below under the filter before trusting it.
- Do not add `DynamicUser=1` to a store that has to outlive the unit unless you
  accept the implicit ownership scheme; recovery and backups become guesswork.

## Start and status

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now agent-gateway.service
systemctl status agent-gateway.service --no-pager
```

`status` is safe to read: the process writes exactly one startup line (version,
bound URL, runtime kind, logical model ids) and, on a failed start, one line
naming the missing variable. There is no request, prompt or credential logging.

To prove the bind rather than just the process, query the health endpoint from
another node on the same private network:

```sh
curl -fsS http://<private-tailnet-ipv4>:<port>/healthz
```

`GET /healthz` is the only unauthenticated route and returns liveness plus the
build version. Everything else requires the bearer credential. Keep the endpoint
inside the private network; it is not a public probe target.

An authenticated read that returns no message content:

```sh
curl -fsS -H "Authorization: Bearer ${AGENT_GATEWAY_TOKEN}" \
  http://<private-tailnet-ipv4>:<port>/v1/models
```

Keep the credential out of the documentation, shell history and unit file. Passing
it via `-H` on the command line is visible to other processes of the same user;
for anything beyond a local check, use curl's `--config -` with a heredoc from your
environment instead.

## Logs

```sh
journalctl -u agent-gateway.service -b --no-pager -n 50
journalctl -u agent-gateway.service -f
```

Expect one startup line per start and one line per startup failure — that is the
whole application log surface. Do not paste full journals into tickets or issues;
treat them like configuration and read them locally.

## Stop

```sh
sudo systemctl stop agent-gateway.service
```

SIGTERM closes the listener, drops open connections and exits 0. In-flight turns
are cut rather than drained, and a turn is only persisted after it completes, so a
client whose turn was interrupted must retry. Idempotency records are in memory:
after a restart, a replayed request is not deduplicated, and a client tool result
for a turn that never completed is rejected.

## Update and rollback

Update, with the service stopped — never with two versions running against one
store:

1. `systemctl stop` the unit.
2. Copy the store directory aside if the update may be rolled back (see below).
3. Fetch the reviewed commit into the repository and check it out.
4. `npm ci` in the repository as the service user's installer (full install for
   tests; the runtime itself only needs `dependencies`).
5. `npm run typecheck && npm test` before starting the service.
6. `systemctl start`, then the two checks from *Start and status*.

Rollback is the same sequence with the previous commit. Native session files under
`storeDir` are written by Pi's session manager, not by this repository; their
on-disk shape is not a compatibility surface, so a rollback across a Pi version
change may leave existing sessions unreadable. Copy the store before updating if
that matters, and roll back the store together with the code.

`storeDir` is what makes a conversation survive a restart at all: routing metadata
lives in `conversation.json` next to each conversation's session directory, and it
includes unanswered client tool calls. Treat a pending tool call as state that
must survive a restart, which is why stopping is safe but deleting is not.

## storeDir retention is an operator duty

The code has no retention policy. Growth is unbounded, and nothing prunes it.

- Path layout: `<storeDir>/conversations/<sha256-of-conversation-key>/` containing
  `conversation.json`, `sessions/` and `workspace/`.
- Owner: the operator. Whatever schedule you choose — age, size cap, disk
  pressure — belongs outside this repository and outside the unit.
- Prune only while the service is stopped, and dry-run first: enumerate
  directories and their last-modified time, review the list, then delete.
- Deletion is silent and irreversible. A pruned conversation id is not restored;
  the next request using that id opens a fresh session with no history, and the
  client sees a new branch rather than an error. A pruned conversation that still
  had an unanswered client tool call loses the ability to resume it.
- Back up by copying the directory while stopped. There is no export endpoint and
  no conversation listing to reconstruct it from.

## What this runbook deliberately does not claim

- One start on one Debian host, checked by hand. No restart policy, update,
  rollback or disk-pressure behaviour was exercised on that host.
- No production readiness: single instance, in-memory conversation registry and
  idempotency store, no retention, no metrics, no readiness vs. liveness split, no
  graceful drain.
- No statement about the Bifrost path, streaming behaviour through a proxy, or any
  client configuration; those belong to the phase 4/5 verification steps in
  [testing](testing.md) and [plan](plan.md), and the one measured proxy run is
  recorded in [the Bifrost notes](integrations/bifrost.md).
- No credentials, hostnames or addresses appear in this repository. Use
  placeholders in any issue, review or report derived from this document.
