# Agent Box — generic rootless container template

**Status 2026-12-06:** **Phase-2-Gate PASS (B4/B5/B12).** Box A remains healthy on
`silex-eden` with its Phase-1 image and three named volumes. Box B runs as
`agentbox-b` with its own rootless daemon, state and credential; smoke, isolation
and all limit triggers are green. The persistent cap is executed as a **512 MiB
ext4 loopback** (`/var/lib/agent-box-b/volumes.ext4`, `/dev/loop0` on
`/var/lib/agent-box-b/volumes`) and the 600 MiB test hit real ENOSPC after
451 MiB. This is a Phase-2 PoC gate, **not a production release**; Phase 3+ and
retention/deletion (Phase 5) remain open.

One generic rootless container, one `agent-gateway` process and one native Pi
agent. Identity and state are supplied by separate volumes; nothing personal is
baked into the image.

## Layout

| Container path | Host backing | Purpose |
|---|---|---|
| `/box/workspace` | named volume `${container}-workspace` | synthetic workspace, `AGENTS.md`, `MEMORY.md`, files |
| `/box/pi-agent` | named volume `${container}-pi-agent` | Pi `settings.json`, empty `auth.json` mountpoint, Pi's own writes |
| `/box/store` | named volume `${container}-store` | gateway-owned native session store |
| `/box/pi-agent/auth.json` | bind mount, read-only | dedicated DeepSeek-only box credential; no runtime copy, value never enters image, repo, notes or logs |

The session store is deliberately **not** inside the workspace and never inside a
Git checkout. The host-side state directory is
`~/.local/state/agent-box/<name>/`; it holds the rootless daemon socket, data
root, generated gateway token, environment file and logs, all mode `0700`/`0600`.

## Box B topology (real run 2026-12-06)

| Item | A | B |
|---|---|---|
| Unix user / state | `companion`, `~/.local/state/agent-box/a` | `agentbox-b`, `/home/agentbox-b/.local/state/agent-box/b` |
| subuid / subgid | `companion:100000:65536` | `agentbox-b:200000:65536` (no overlap) |
| daemon | rootless, own socket/data root | rootless, own socket/data root, transient `agent-box-b-daemon.scope`, Linger=yes, no container autostart |
| container | `agent-box-a` | `agent-box-b` |
| host port | `127.0.0.1:18787` | `127.0.0.1:18788` |
| principal | `box-a` | `box-b` |
| credential | A-only `pi-auth.json` | B-only `pi-auth.json` |
| phase label | `1` | `2` |
| data storage | three named volumes | **three binds under the 512 MiB ext4 loopback**; named volumes remain as rollback |

Both boxes use the **same template and pinned versions**; B is a parameter set, not
a fork. A keeps its measured `agent-gateway-box:phase1` image (`3138d884…`).
B uses `agent-gateway-box:phase2`, built from the current source on A's daemon
without retagging or restarting A, so it contains the turn-budget code. Docker
volume names are disjoint (`agent-box-a-*` / `agent-box-b-*`), and each daemon
has its own data root, so equal client conversation ids and equal logical model
names cannot collide.

### Control without root

B's daemon belongs to `agentbox-b`. Starting or stopping that daemon and creating
the B container require switching to B's identity; those one-time steps stay with
Yazan. After the daemon is up, the First Mate can control B's **containers**
without root: `AGENT_BOX_OPERATOR_USER=companion` makes `box-daemon.sh` add a
granular ACL on the runtime directory/socket and `box-run.sh` add a read ACL on
the gateway token. No sudoers rule, Docker group or host-wide permission is added.

The ACL is deliberately limited to B's `run/` directory and token. It is **not** a
grant on B's data root or credential file. Any authority over B's daemon is
operator authority over B's containers; A's agent cannot reach that host socket,
path or loopback port from inside its own container. The B credential remains
readable only by B (and by B's daemon when it performs the read-only bind).

The Pi auth file is a **dedicated box credential**, not the host's
`~/.pi/agent/auth.json`. `box-run.sh` takes `AGENT_BOX_PI_AUTH_FILE` (absolute
path) or defaults to `~/.local/state/agent-box/<name>/pi-auth.json`; it refuses a
path that resolves to, or is the same file as, the host Pi auth file. The file is
mounted **read-only directly at `/box/pi-agent/auth.json`**. Docker creates an
empty mountpoint file in the writable agent volume; Pi can create its lock beside
that mount, but no credential value is copied into the volume. The entrypoint only
checks presence/readability and never copies or deletes auth. This is a static
DeepSeek API key: no refresh is promised. The gateway token is generated locally
into `~/.local/state/agent-box/<name>/gateway-token` and is never printed.

## Prerequisites

- The two separately approved host packages: `uidmap` and `slirp4netns`.
  `newuidmap`, `newgidmap` and `slirp4netns` must be on `PATH`.
- `/etc/subuid` and `/etc/subgid` for `companion` (already present on eden) and,
  for B, a non-overlapping range for `agentbox-b` (proposed `200000:65536`).
- No rootful Docker fallback. A rootful socket is never used.
- Network access to pull the pinned Node image and run `npm ci` during the first
  image build. B does not rebuild: the Phase-2 image built on A's daemon is
  loaded into B's own daemon, so the same pinned code runs in both boxes.
- A readable, dedicated DeepSeek-only box auth file at
  `~/.local/state/agent-box/<name>/pi-auth.json`, or at the absolute path in
  `AGENT_BOX_PI_AUTH_FILE`. The host Pi auth file is **not** used. Its value is
  not inspected or printed by these scripts; a missing file blocks the box with a
  clear error before any container starts.
- For B only: the `agentbox-b` host user, its own state directory and a
  dedicated credential owned by it. The First Mate gets traverse/read ACLs on
  exactly the run socket and gateway token, never on the data root or credential.

## Commands

### Box A (measured, unchanged)

```sh
# Provide a dedicated DeepSeek-only box credential first. Do not point this at
# ~/.pi/agent/auth.json; box-run.sh refuses that path explicitly.
#   default: ~/.local/state/agent-box/a/pi-auth.json (mode 0600)
#   or:      export AGENT_BOX_PI_AUTH_FILE=/absolute/path/to/box-auth.json

# One throwaway rootless daemon: own socket, own data root, no systemd/linger.
# It adds /usr/sbin:/sbin to PATH because dockerd-rootless.sh calls sysctl inside
# its network namespace; a trimmed agent PATH can otherwise fail with exit 127.
sh deploy/box/box-daemon.sh start

# Build the image on first use and create/start exactly one box.
sh deploy/box/box-run.sh

# Healthz, models, JSON, SSE, native tool action, memory, process restart,
# container restart and persistence.
/opt/agent-gateway/node-v24.21.0/bin/node deploy/box/box-smoke.mjs

# Stop only the PoC daemon. The box volumes remain for inspection/recovery.
sh deploy/box/box-daemon.sh stop
```

### Box B setup (for Yazan; not executed by the agent)

Run these once as root. They create only B's identity, state, credential location
and an immutable script copy; they do not start the box and do not touch A.

```sh
B_STATE=/home/agentbox-b/.local/state/agent-box/b

# Identity and non-overlapping user-namespace ranges.
getent passwd agentbox-b >/dev/null || useradd --create-home --user-group --shell /bin/bash agentbox-b
grep -qxF 'agentbox-b:200000:65536' /etc/subuid || echo 'agentbox-b:200000:65536' >> /etc/subuid
grep -qxF 'agentbox-b:200000:65536' /etc/subgid || echo 'agentbox-b:200000:65536' >> /etc/subgid

# B-owned state. The First Mate may traverse to the run/token paths only.
install -d -m 0700 -o agentbox-b -g agentbox-b \
  /home/agentbox-b /home/agentbox-b/.local \
  /home/agentbox-b/.local/state /home/agentbox-b/.local/state/agent-box "$B_STATE"
for d in /home/agentbox-b /home/agentbox-b/.local /home/agentbox-b/.local/state \
  /home/agentbox-b/.local/state/agent-box "$B_STATE"; do
  setfacl -m u:companion:x "$d"
done

# Move, never copy, the already prepared B credential. Metadata is enough to verify.
mv /home/companion/.local/state/agent-box/b/pi-auth.json "$B_STATE/pi-auth.json"
chown agentbox-b:agentbox-b "$B_STATE/pi-auth.json"
chmod 0600 "$B_STATE/pi-auth.json"
rmdir /home/companion/.local/state/agent-box/b
stat -c '%A %U:%G %s %n' "$B_STATE/pi-auth.json"

# B cannot read the repository under the First Mate's 0700 home. Install the same
# scripts root-owned and read-only, so B never executes a writable checkout.
install -d -m 0755 -o root -g root /opt/agent-box
cp -a /home/companion/Projects/agent-gateway/deploy/box/. /opt/agent-box/
chown -R root:root /opt/agent-box
chmod -R go-w /opt/agent-box
```

### Persistent disk cap (executed, 512 MiB total)

The executed cap is a **512 MiB ext4 loopback filesystem** (`/dev/loop0`, mounted
`rw,nosuid,nodev,relatime`) at `/var/lib/agent-box-b/volumes`, holding exactly
three directories: `workspace/`, `pi-agent/` and `store/`. They belong to
`200000:agentbox-b`, mode `0770` (container-root mapping). `box-run.sh` binds
them when `AGENT_BOX_VOLUME_ROOT` is set; it refuses a missing or symlinked
subdirectory and never creates the host root itself. No fstab entry, no autostart.

```sh
# As root/First Mate, once. No fstab entry, no autostart, no package.
VOL_ROOT=/var/lib/agent-box-b/volumes
VOL_IMAGE=/var/lib/agent-box-b/volumes.ext4
install -d -m 0700 -o agentbox-b -g agentbox-b /var/lib/agent-box-b
truncate -s 512M "$VOL_IMAGE"
mkfs.ext4 -F -L agent-box-b "$VOL_IMAGE"
install -d -m 0700 -o agentbox-b -g agentbox-b "$VOL_ROOT"
mount -o loop,nodev,nosuid "$VOL_IMAGE" "$VOL_ROOT"
# Container root maps to host subuid 200000; the daemon traverses via group.
chown 200000:agentbox-b "$VOL_ROOT"
chmod 0770 "$VOL_ROOT"
install -d -m 0770 -o 200000 -g agentbox-b \
  "$VOL_ROOT/workspace" "$VOL_ROOT/pi-agent" "$VOL_ROOT/store"
```

Migration preserves the synthetic B data. The executed run needed one correction:
the first copy used the volume surface instead of `_data/`, which created a nested
`/box/pi-agent/_data/auth.json` and aborted isolation without a leak. The nested
copies were moved to
`/home/agentbox-b/.local/state/agent-box/b/migration-nested-backup/` and not
deleted; the corrected copy uses `_data/.`. Named volumes remain as rollback.

```sh
# Refresh the root-owned B script copy first: box-run.sh now supports
# AGENT_BOX_VOLUME_ROOT. This is a First-Mate host action, not sudo by the agent.
install -d -m 0755 -o root -g root /opt/agent-box
cp -a /home/companion/Projects/agent-gateway/deploy/box/. /opt/agent-box/
chown -R root:root /opt/agent-box
chmod -R go-w /opt/agent-box

B_DOCKER=unix:///home/agentbox-b/.local/state/agent-box/b/run/docker.sock

# Stop B before copying, so no writer touches the named volumes. They stay as
# rollback data even after the old container object is removed.
DOCKER_HOST="$B_DOCKER" docker stop agent-box-b
SRC=/home/agentbox-b/.local/state/agent-box/b/docker/volumes
cp -a "$SRC/agent-box-b-workspace/_data/." "$VOL_ROOT/workspace/"
cp -a "$SRC/agent-box-b-pi-agent/_data/." "$VOL_ROOT/pi-agent/"
cp -a "$SRC/agent-box-b-store/_data/." "$VOL_ROOT/store/"
DOCKER_HOST="$B_DOCKER" docker rm agent-box-b

# Recreate with the Box B start command below; it already sets
# AGENT_BOX_VOLUME_ROOT=/var/lib/agent-box-b/volumes.
```

`box-run.sh` refuses to start an existing container whose mounts do not match the
requested bind root, so the old container must be removed deliberately. The cap
is **512 MiB for all three B volumes together**, not per volume; ext4 metadata
reduces usable space slightly. It does **not** bound the Docker image/daemon data
roots or host state outside those three directories.

Rollback: stop/remove the bind-root B container, recreate B without
`AGENT_BOX_VOLUME_ROOT` (the named volumes remain), then unmount the loopback.
Keep `volumes.ext4` for inspection; after a reboot the loopback must be mounted
again manually. Retention and conversation/agent deletion are Phase 5, not a new
Phase-2 blocker.

### Box B start and load (for Yazan; one-time)

```sh
B_STATE=/home/agentbox-b/.local/state/agent-box/b
A_STATE=/home/companion/.local/state/agent-box/a
B_DOCKER=unix://$B_STATE/run/docker.sock

# Build the Phase-2 image from the current source on A's daemon. This does not
# stop or replace A and does not retag the Phase-1 image.
DOCKER_HOST=unix://$A_STATE/run/docker.sock \
  docker build -f deploy/box/Dockerfile -t agent-gateway-box:phase2 .

# Start B's own rootless daemon. The operator ACL is applied to run/ and socket.
sudo -u agentbox-b env HOME=/home/agentbox-b \
  AGENT_BOX_NAME=b AGENT_BOX_STATE="$B_STATE" \
  AGENT_BOX_OPERATOR_USER=companion \
  sh /opt/agent-box/box-daemon.sh start

# Load the Phase-2 image (built on A's daemon from the current source) into B;
# do not rebuild under B and do not retag the running Phase-1 image.
DOCKER_HOST=unix://$A_STATE/run/docker.sock docker save agent-gateway-box:phase2 | \
  sudo -u agentbox-b env DOCKER_HOST="$B_DOCKER" docker load

# Create/start B from the same template. This is the only B creation step.
sudo -u agentbox-b env HOME=/home/agentbox-b \
  AGENT_BOX_NAME=b AGENT_BOX_STATE="$B_STATE" AGENT_BOX_PORT=18788 \
  AGENT_BOX_PHASE=2 AGENT_BOX_OPERATOR_USER=companion \
  AGENT_BOX_PI_AUTH_FILE="$B_STATE/pi-auth.json" \
  AGENT_BOX_IMAGE=agent-gateway-box:phase2 \
  AGENT_BOX_VOLUME_ROOT=/var/lib/agent-box-b/volumes \
  sh /opt/agent-box/box-run.sh
```

After this, the First Mate can restart/inspect/exec B containers through the
socket ACL and read only the gateway token. Starting or stopping B's daemon and
any credential rotation stay with Yazan; no sudoers entry is created.

### Box B measurements (First Mate, no root)

```sh
B_STATE=/home/agentbox-b/.local/state/agent-box/b
NODE=/opt/agent-gateway/node-v24.21.0/bin/node

# Full Phase-1 smoke against B, including both restart cases.
AGENT_BOX_NAME=b AGENT_BOX_STATE="$B_STATE" AGENT_BOX_PORT=18788 "$NODE" deploy/box/box-smoke.mjs

# A also stays untouched: real cross-box nonce, mount, process and network probes.
AGENT_BOX_B_STATE="$B_STATE" \
  AGENT_BOX_B_VOLUME_ROOT=/var/lib/agent-box-b/volumes \
  "$NODE" deploy/box/box-isolation.mjs

# Trigger B's CPU, RAM, PID, /tmp, persistent-volume and turn-time limits.
AGENT_BOX_NAME=b AGENT_BOX_STATE="$B_STATE" \
  AGENT_BOX_VOLUME_ROOT=/var/lib/agent-box-b/volumes \
  "$NODE" deploy/box/box-limits.mjs
```

**Finaler Lauf 2026-12-06:** alle drei Skripte **PASS**. Smoke
`box-conv-1796550036718-f7121452` / `box-ws-1796550036718-36f812d0`, PID 9→160;
Isolation `isolation-shared-1796550049914-86f99c81` (Named A + Bind B, keine
Cross-Mounts/Prozesse/Sockets/Netzwerk); Limits inklusive persistentem 600-MiB-Test
ENFORCED (ENOSPC nach 451 MiB/472780800 B, Datei entfernt, andere Pfade
beschreibbar, B healthy). Damit ist das **Phase-2-Gate B4/B5/B12 PASS**, aber
**keine Produktionsfreigabe**; Phase 3+ und Retention/Löschung (Phase 5) bleiben
offen.

`box-run.sh` is idempotent: an existing stopped container is started, not
recreated. Rebuild deliberately with a new image tag if the template changes;
the script does not silently recreate a box with changed volumes.

The first model turn needs a real provider. The default Pi settings use the
direct DeepSeek provider and `deepseek-chat`, matching the measured Phase-0
route. The smoke test uses synthetic data only. If the dedicated credential or
route is not approved for this purpose, stop before the model turns and report
that one blocker; do not copy a production secret, use the host Pi auth file or
switch providers. A missing dedicated credential fails closed before the
container starts, so the model part is cleanly blocked rather than silently
running without auth.

## Hardening applied by `box-run.sh`

- no Docker socket and no host network;
- `--read-only` root filesystem, writable only through the three named volumes
  and a `noexec,nosuid,nodev` `/tmp` tmpfs;
- `--cap-drop ALL`, `--security-opt no-new-privileges:true`;
- defaults `--pids-limit 256`, `--memory 512m`, `--cpus 1.0`, overridable per box
  through `AGENT_BOX_PIDS_LIMIT`, `AGENT_BOX_MEMORY`, `AGENT_BOX_CPUS`;
- `AGENT_GATEWAY_REQUEST_TIMEOUT_MS` (box default from
  `AGENT_BOX_TURN_TIMEOUT_MS=120000`) is a real per-turn wall-clock abort in the
  gateway, not only a descriptive flag;
- only `127.0.0.1:<port>:8787` on the host; the gateway binds `0.0.0.0` inside
  the private container network namespace so Docker can forward, not on a host
  interface;
- the dedicated auth file is a direct read-only bind at `/box/pi-agent/auth.json`,
  not a secret mount and not a runtime copy;
- checks that the daemon reports `rootless` and refuses otherwise.

The container's root is root inside the rootless user namespace, not host root,
and it has no Linux capabilities. A distinct non-root in-box UID remains later
work; Phase 2's new boundary is the second host Unix user and daemon.

### Disk limits: tmpfs and the executed 512 MiB loopback

`docker run --storage-opt size=64m` is accepted on this host but is **not
enforced**: `df` still showed the full 150 GiB filesystem and an 80 MiB write
succeeded. Rootless overlay2 on the ext3 host filesystem has no project quota.
Without `AGENT_BOX_VOLUME_ROOT`, the three persistent volumes are unbounded and
`box-limits.mjs` keeps the old `NOT ENFORCED` report. With the executed 512 MiB
ext4 loopback root, the script verifies the three bind sources, writes 600 MiB
into `/box/workspace`, preserves the real ENOSPC/status, removes the test file in
a `finally`, verifies the other two volume paths, and requires B healthy again.
The final run reached ENOSPC after 451 MiB (472780800 B) with `dd=1`,
`fileRemoved=true` and `otherPathsWritable=true`. The `/tmp` tmpfs (`128 MiB`)
remains a separate real cap. Neither cap bounds the Docker image/daemon data
roots; the loopback cap applies only to the three persistent agent volumes.

## What the smoke test measures

1. `GET /healthz` and authenticated `GET /v1/models`.
2. A JSON native turn with the same `X-Agent-Conversation-Id`. It knows two
   independent synthetic nonces: the conversation nonce and the workspace nonce.
3. A harmless shell/file action (`PROOF.txt`) and a controlled memory entry
   (`MEMORY.md`) performed by the model's own tools. Only the workspace nonce is
   written; the conversation nonce must not appear in any workspace file.
4. A second conversation with SSE and a terminating `[DONE]`.
5. A process-only restart: the actual gateway node PID is captured, the child is
   killed, the probe waits until that PID is gone and a different gateway PID is
   running, then the container `StartedAt` stays unchanged and the same
   conversation still recalls the conversation nonce from the transcript, while
   the workspace files contain only the workspace nonce.
6. A container restart: `StartedAt` changes, then a first turn on the same
   conversation runs **without tools** and must repeat the conversation nonce
   from the persisted transcript. Only afterwards are `PROOF.txt` and `MEMORY.md`
   checked separately; they must contain the workspace nonce and not the
   conversation nonce. A full-workspace search confirms the same absence.

It does not test B8/idempotency after a restart, Bifrost, ERP, Open WebUI,
Conduit or Minis. `box-isolation.mjs` is the separate two-box proof; it is not
run by this smoke and never starts a box itself.

## Rollback

Box A after review, and only for this throwaway box:

```sh
docker rm -f agent-box-a
docker volume rm agent-box-a-workspace agent-box-a-pi-agent agent-box-a-store
sh deploy/box/box-daemon.sh stop
rm -rf ~/.local/state/agent-box/a
```

Box B uses its own daemon, so the same commands are run as B through the socket
or by Yazan; A is not touched:

```sh
B_STATE=/home/agentbox-b/.local/state/agent-box/b
sudo -u agentbox-b env HOME=/home/agentbox-b AGENT_BOX_NAME=b AGENT_BOX_STATE="$B_STATE" \
  sh /opt/agent-box/box-daemon.sh stop
# After the daemon is stopped, Yazan decides about the B credential and the
# user; deleting them is destructive and is not part of an automatic rollback.
```

No rootful Docker, productive container, port, unit or `/opt` path is changed by
this template. The host Pi auth file is not touched or used. The generated
gateway token and the default dedicated box credential disappear with the state
directory; an explicitly chosen `AGENT_BOX_PI_AUTH_FILE` path is left alone. The
agent volume keeps only an empty `auth.json` mountpoint, not a credential copy.
