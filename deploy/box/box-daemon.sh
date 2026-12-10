#!/bin/sh
# Start or stop the throwaway rootless Docker daemon for one Agent Box.
#
# This never touches the rootful daemon, systemd or an existing Docker socket.
# State, socket, data root and logs live under the box's own state directory.
# The defaults describe box A. Box B sets AGENT_BOX_NAME=b and its own state.
#
# With AGENT_BOX_OPERATOR_USER set, the daemon grants that existing non-root
# host user access to the socket through granular ACLs. That is the narrow way
# for the First Mate to run container-level checks without root or user switching;
# it does not grant access to the box's data root or credential file.
set -eu

name=${AGENT_BOX_NAME:-a}
state_root=${AGENT_BOX_STATE:-"$HOME/.local/state/agent-box/$name"}
operator=${AGENT_BOX_OPERATOR_USER:-}
runtime_dir=$state_root/run
data_root=$state_root/docker
exec_root=$state_root/exec
rootlesskit_state=$state_root/rootlesskit
pid_file=$state_root/daemon.pid
log_file=$state_root/daemon.log

# The rootless script calls sysctl inside its network namespace. A trimmed
# interactive PATH may omit /usr/sbin; add it for this process only.
export PATH="/usr/sbin:/sbin:$PATH"

export XDG_RUNTIME_DIR=$runtime_dir
export DOCKER_HOST="unix://$runtime_dir/docker.sock"
export DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR=$rootlesskit_state
export DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns
export DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=builtin
export DOCKERD_ROOTLESS_ROOTLESSKIT_DISABLE_HOST_LOOPBACK=true

usage() {
  echo "usage: $0 start|status|stop|logs" >&2
  exit 2
}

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

grant_operator_access() {
  # Default ACL on the runtime directory covers a socket created later; the
  # explicit entry covers a socket that already existed before this start.
  setfacl -m "u:${operator}:x" "$state_root"
  setfacl -m "u:${operator}:rwx" "$runtime_dir"
  setfacl -d -m "u:${operator}:rw" "$runtime_dir"
  if [ -S "$runtime_dir/docker.sock" ]; then
    setfacl -m "u:${operator}:rw" "$runtime_dir/docker.sock"
  fi
}

prepare() {
  mkdir -p "$state_root" "$runtime_dir" "$data_root" "$exec_root" "$rootlesskit_state"
  if [ -n "$operator" ]; then
    # 0711 keeps the directories unlistable while allowing the ACL entry through.
    # Data, exec and rootlesskit state stay 0700 so operator traversal of the
    # state root cannot reach images, volumes or the daemon's private state.
    chmod 0711 "$state_root" "$runtime_dir"
    chmod 700 "$data_root" "$exec_root" "$rootlesskit_state"
    grant_operator_access
  else
    chmod 700 "$state_root" "$runtime_dir" "$data_root" "$exec_root" "$rootlesskit_state"
  fi
}

daemon_up() {
  docker info >/dev/null 2>&1
}

case ${1:-start} in
  start)
    prepare
    if daemon_up; then
      if [ -n "$operator" ]; then
        # An already-running daemon gets the socket ACL on this explicit start too.
        grant_operator_access
      fi
      echo "rootless daemon already reachable at $DOCKER_HOST"
      exit 0
    fi
    for binary in newuidmap newgidmap slirp4netns dockerd-rootless.sh; do
      if ! command -v "$binary" >/dev/null 2>&1; then
        echo "missing $binary; the approved host packages are uidmap and slirp4netns" >&2
        exit 1
      fi
    done
    : >"$log_file"
    chmod 600 "$log_file"
    nohup dockerd-rootless.sh \
      --host "$DOCKER_HOST" \
      --data-root "$data_root" \
      --exec-root "$exec_root" \
      >"$log_file" 2>&1 &
    echo $! >"$pid_file"
    chmod 600 "$pid_file"

    i=0
    while [ "$i" -lt 60 ]; do
      if daemon_up; then
        if docker info --format '{{json .SecurityOptions}}' | grep -q rootless; then
          [ -n "$operator" ] && grant_operator_access
          echo "rootless daemon ready at $DOCKER_HOST"
          exit 0
        fi
        echo "daemon is reachable but does not report rootless; refusing" >&2
        exit 1
      fi
      i=$((i + 1))
      sleep 1
    done
    echo "rootless daemon did not become ready; last log lines:" >&2
    tail -n 20 "$log_file" >&2 || true
    exit 1
    ;;
  status)
    if daemon_up; then
      docker info --format 'server={{.ServerVersion}} root={{.DockerRootDir}} security={{json .SecurityOptions}}'
    else
      echo "rootless daemon not reachable at $DOCKER_HOST" >&2
      exit 1
    fi
    ;;
  stop)
    if [ ! -f "$pid_file" ]; then
      echo "no pid file at $pid_file" >&2
      exit 1
    fi
    pid=$(cat "$pid_file")
    if ! kill -TERM "$pid" 2>/dev/null; then
      echo "daemon pid $pid is not running" >&2
      exit 1
    fi
    i=0
    while [ "$i" -lt 30 ]; do
      if ! kill -0 "$pid" 2>/dev/null; then
        rm -f "$pid_file"
        echo "rootless daemon stopped"
        exit 0
      fi
      i=$((i + 1))
      sleep 1
    done
    echo "daemon pid $pid still alive; inspect $log_file" >&2
    exit 1
    ;;
  logs)
    tail -n 100 "$log_file"
    ;;
  *)
    usage
    ;;
esac
