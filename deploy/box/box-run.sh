#!/bin/sh
# Create or start one box against that box's own rootless daemon.
#
# Every Phase-1 default stays unchanged for box A. Box B sets AGENT_BOX_NAME=b,
# AGENT_BOX_PORT=18788, AGENT_BOX_PHASE=2 and its own AGENT_BOX_STATE; the same
# image and the same isolation rules are used. No rootful Docker fallback, no
# Docker socket in the container, no host network, no public listener. The only
# host credential is a *dedicated box* Pi auth file (never the host Pi auth file),
# mounted read-only directly at /box/pi-agent/auth.json; its value is never
# written to the repository or printed, and no runtime copy is made.
set -eu

name=${AGENT_BOX_NAME:-a}
state_root=${AGENT_BOX_STATE:-"$HOME/.local/state/agent-box/$name"}
runtime_dir=$state_root/run
export DOCKER_HOST="unix://$runtime_dir/docker.sock"

container=${AGENT_BOX_CONTAINER:-agent-box-$name}
image=${AGENT_BOX_IMAGE:-agent-gateway-box:phase1}
# A keeps its measured phase1 tag; B runs with AGENT_BOX_IMAGE=agent-gateway-box:phase2.
port=${AGENT_BOX_PORT:-18787}
# Host bind address for the published gateway port. Default stays loopback-only;
# a tailnet address is explicit and never 0.0.0.0 (see the A/B isolation notes).
bind=${AGENT_BOX_BIND:-127.0.0.1}
phase=${AGENT_BOX_PHASE:-1}
memory=${AGENT_BOX_MEMORY:-512m}
cpus=${AGENT_BOX_CPUS:-1.0}
pids_limit=${AGENT_BOX_PIDS_LIMIT:-256}
tmpfs_size=${AGENT_BOX_TMPFS_SIZE:-128m}
turn_timeout_ms=${AGENT_BOX_TURN_TIMEOUT_MS:-120000}
# Optional host user that may reach this box's daemon socket and gateway token.
# Empty by default: Phase 1 remains operator-private. Box B sets it to the
# First Mate's host user so container-level control needs no root and no sudo.
operator=${AGENT_BOX_OPERATOR_USER:-}
# Optional absolute root for three pre-existing bind-mount directories. Empty is
# the Phase-1/Phase-2 named-volume default; box B uses an ext4 loopback here.
# This script never creates the host directory or its subdirectories.
volume_root=${AGENT_BOX_VOLUME_ROOT:-}
token_file=$state_root/gateway-token
env_file=$state_root/gateway.env
# A dedicated DeepSeek-only box credential. There is deliberately no implicit
# fallback to ~/.pi/agent/auth.json, which may hold every provider credential.
auth_file=${AGENT_BOX_PI_AUTH_FILE:-"$state_root/pi-auth.json"}

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)

# Reject flag injection: these values are expanded into docker options.
case "$port" in
  ''|*[!0-9]*) echo "AGENT_BOX_PORT must be a TCP port number" >&2; exit 1 ;;
esac
case "$bind" in
  127.0.0.1|100.*) : ;;
  *) echo "AGENT_BOX_BIND must be 127.0.0.1 or a 100.x tailnet address" >&2; exit 1 ;;
esac
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  echo "AGENT_BOX_PORT must be between 1 and 65535" >&2
  exit 1
fi
case "$phase" in
  ''|*[!0-9]*) echo "AGENT_BOX_PHASE must be a number" >&2; exit 1 ;;
esac
for value in "$memory" "$tmpfs_size"; do
  if ! printf '%s' "$value" | grep -Eq '^[0-9]+[bkmgBKMG]?$'; then
    echo "memory and tmpfs sizes must look like 512m or 1g" >&2
    exit 1
  fi
done
if ! printf '%s' "$cpus" | grep -Eq '^[0-9]+([.][0-9]+)?$' || [ "$cpus" = "0" ]; then
  echo "AGENT_BOX_CPUS must be a positive decimal number" >&2
  exit 1
fi
if ! printf '%s' "$pids_limit" | grep -Eq '^[1-9][0-9]*$'; then
  echo "AGENT_BOX_PIDS_LIMIT must be a positive integer" >&2
  exit 1
fi
if ! printf '%s' "$turn_timeout_ms" | grep -Eq '^[1-9][0-9]*$'; then
  echo "AGENT_BOX_TURN_TIMEOUT_MS must be a positive integer" >&2
  exit 1
fi
if [ -n "$operator" ]; then
  if [ "$operator" = "root" ] || ! printf '%s' "$operator" | grep -Eq '^[a-z_][a-z0-9_-]*[$]?$'; then
    echo "AGENT_BOX_OPERATOR_USER must be an existing non-root host user" >&2
    exit 1
  fi
  if ! getent passwd "$operator" >/dev/null 2>&1; then
    echo "AGENT_BOX_OPERATOR_USER does not exist on this host" >&2
    exit 1
  fi
  if ! command -v setfacl >/dev/null 2>&1; then
    echo "AGENT_BOX_OPERATOR_USER requires setfacl" >&2
    exit 1
  fi
fi

if [ -n "$volume_root" ]; then
  case "$volume_root" in
    /*) ;;
    *) echo "AGENT_BOX_VOLUME_ROOT must be an absolute path" >&2; exit 1 ;;
  esac
  case "$volume_root" in
    *"/../"*|*"/.."|*"/./"*|*"/."|*"//"*|*","*|*";"*|*"="*|*[[:space:]]*)
      echo "AGENT_BOX_VOLUME_ROOT must not contain traversal, duplicate separators, commas, semicolons, equals signs or whitespace" >&2
      exit 1
      ;;
  esac
  if [ "$volume_root" = "/" ] || [ ! -d "$volume_root" ]; then
    echo "AGENT_BOX_VOLUME_ROOT must be an existing, non-root directory" >&2
    exit 1
  fi
  if ! volume_root=$(CDPATH= cd -- "$volume_root" && pwd -P); then
    echo "AGENT_BOX_VOLUME_ROOT is not traversable" >&2
    exit 1
  fi
  for sub in workspace pi-agent store; do
    dir=$volume_root/$sub
    if [ -L "$dir" ] || [ ! -d "$dir" ]; then
      echo "AGENT_BOX_VOLUME_ROOT must already contain a real directory: $dir" >&2
      exit 1
    fi
    if ! resolved=$(CDPATH= cd -- "$dir" && pwd -P); then
      echo "volume subdirectory is not traversable: $dir" >&2
      exit 1
    fi
    if [ "$resolved" != "$dir" ]; then
      echo "refusing symlinked/traversing volume source: $dir -> $resolved" >&2
      exit 1
    fi
  done
  mount_workspace="type=bind,src=${volume_root}/workspace,dst=/box/workspace"
  mount_pi_agent="type=bind,src=${volume_root}/pi-agent,dst=/box/pi-agent"
  mount_store="type=bind,src=${volume_root}/store,dst=/box/store"
else
  mount_workspace="type=volume,src=${container}-workspace,dst=/box/workspace"
  mount_pi_agent="type=volume,src=${container}-pi-agent,dst=/box/pi-agent"
  mount_store="type=volume,src=${container}-store,dst=/box/store"
fi

if ! docker info >/dev/null 2>&1; then
  echo "rootless daemon not reachable at $DOCKER_HOST; run deploy/box/box-daemon.sh start" >&2
  exit 1
fi
if ! docker info --format '{{json .SecurityOptions}}' | grep -q rootless; then
  echo "refusing: the daemon on $DOCKER_HOST is not rootless" >&2
  exit 1
fi
case "$auth_file" in
  /*) ;;
  *)
    echo "AGENT_BOX_PI_AUTH_FILE must be an absolute path to a dedicated box credential" >&2
    exit 1
    ;;
esac
# Metadata-only comparison: path and inode, never the credential contents.
auth_real=$(realpath "$auth_file" 2>/dev/null || printf '%s' "$auth_file")
host_auth_real=$(realpath "$HOME/.pi/agent/auth.json" 2>/dev/null || printf '%s' "$HOME/.pi/agent/auth.json")
if [ "$auth_real" = "$host_auth_real" ]; then
  echo "refusing: AGENT_BOX_PI_AUTH_FILE resolves to the host Pi auth file" >&2
  echo "use a dedicated DeepSeek-only box credential instead" >&2
  exit 1
fi
# Also catch a hard link, which realpath cannot distinguish from a separate path.
auth_id=$(stat -c '%d:%i' "$auth_file" 2>/dev/null || true)
host_auth_id=$(stat -c '%d:%i' "$HOME/.pi/agent/auth.json" 2>/dev/null || true)
if [ -n "$auth_id" ] && [ "$auth_id" = "$host_auth_id" ]; then
  echo "refusing: AGENT_BOX_PI_AUTH_FILE is the same file as the host Pi auth file" >&2
  echo "use a dedicated DeepSeek-only box credential instead" >&2
  exit 1
fi
if [ ! -f "$auth_file" ] || [ ! -r "$auth_file" ]; then
  echo "missing dedicated box Pi auth file at $auth_file" >&2
  echo "set AGENT_BOX_PI_AUTH_FILE or place a dedicated DeepSeek-only auth.json there" >&2
  echo "the host Pi auth file is deliberately not used" >&2
  exit 1
fi

mkdir -p "$state_root"
if [ -n "$operator" ]; then
  # Traverse only; the operator still cannot list the box state.
  chmod 0711 "$state_root"
  setfacl -m "u:${operator}:x" "$state_root"
else
  chmod 700 "$state_root"
fi
umask 077
if [ ! -s "$token_file" ]; then
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 >"$token_file"
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$token_file"
  fi
fi
chmod 600 "$token_file"
if [ -n "$operator" ]; then
  # The operator may read the gateway token to drive the box's HTTP API; the
  # value is never printed by this script or by the box tools.
  setfacl -m "u:${operator}:r" "$token_file"
fi

cat >"$env_file" <<EOF
AGENT_GATEWAY_TOKEN=$(cat "$token_file")
AGENT_GATEWAY_RUNTIME=pi-native
AGENT_GATEWAY_HOST=0.0.0.0
AGENT_GATEWAY_PORT=8787
AGENT_GATEWAY_MODELS=assistant
AGENT_GATEWAY_PRINCIPAL_ID=box-$name
PI_NATIVE_CWD=/box/workspace
PI_NATIVE_AGENT_DIR=/box/pi-agent
PI_CODING_AGENT_DIR=/box/pi-agent
PI_STORE_DIR=/box/store
AGENT_GATEWAY_REQUEST_TIMEOUT_MS=$turn_timeout_ms
EOF
chmod 600 "$env_file"

if ! docker image inspect "$image" >/dev/null 2>&1; then
  if [ ! -f "$repo_root/package.json" ]; then
    echo "image $image is missing and $repo_root is not a build context" >&2
    echo "load the shared image into this daemon or run this script from the repository" >&2
    exit 1
  fi
  echo "building $image from deploy/box/Dockerfile"
  docker build -f "$repo_root/deploy/box/Dockerfile" -t "$image" "$repo_root"
fi

if docker container inspect "$container" >/dev/null 2>&1; then
  if [ -n "$volume_root" ]; then
    mount_map=$(docker inspect -f '{{range .Mounts}}{{.Destination}}={{.Source}};{{end}}' "$container")
    for sub in workspace pi-agent store; do
      if ! printf '%s' "$mount_map" | grep -Fq "/box/$sub=$volume_root/$sub;"; then
        echo "refusing: existing $container does not use the AGENT_BOX_VOLUME_ROOT sources" >&2
        echo "stop and remove it deliberately before recreating with bind mounts" >&2
        exit 1
      fi
    done
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' "$container")" = "true" ]; then
    echo "$container already running"
  else
    echo "starting existing $container (volumes and configuration are kept)"
    docker start "$container" >/dev/null
  fi
else
  docker run -d \
    --name "$container" \
    --label "agent-box=$container" \
    --label "agent-box.phase=$phase" \
    --init \
    --read-only \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=$tmpfs_size \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --pids-limit "$pids_limit" \
    --memory "$memory" \
    --cpus "$cpus" \
    --network bridge \
    -p "${bind}:${port}:8787" \
    --env-file "$env_file" \
    --mount "$mount_workspace" \
    --mount "$mount_pi_agent" \
    --mount "$mount_store" \
    --mount "type=bind,src=${auth_file},dst=/box/pi-agent/auth.json,readonly" \
    "$image" >/dev/null
fi

i=0
while [ "$i" -lt 90 ]; do
  if curl -fsS "http://${bind}:${port}/healthz" >/dev/null 2>&1; then
    echo "box ready: http://${bind}:${port}"
    echo "gateway token file: $token_file (value not printed)"
    exit 0
  fi
  i=$((i + 1))
  sleep 1
done

echo "box did not answer /healthz; last container log lines:" >&2
docker logs --tail 30 "$container" >&2 || true
exit 1
