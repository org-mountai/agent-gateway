#!/bin/sh
# Keep one gateway process alive inside the container.
#
# A process-only restart is a Phase-1 test case: killing the node child must not
# recreate the container or its volumes. `docker stop` sends TERM to PID 1 and is
# forwarded here, where the child is stopped and the supervisor exits.
set -u

child=

stop() {
  if [ -n "${child:-}" ]; then
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" 2>/dev/null || true
  fi
  exit 0
}

trap stop TERM INT

while :; do
  node src/main.ts &
  child=$!
  set +e
  wait "$child"
  status=$?
  set -e
  echo "box: gateway exited with status $status; restarting" >&2
  sleep 1
done
