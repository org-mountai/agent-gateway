#!/bin/sh
# Prepare the three persistent paths, seed generic defaults once, verify the
# read-only auth bind, then hand over to the supervisor.
#
# This runs as the container's root inside the rootless user namespace. It is not
# host root and the container has no Linux capabilities. A non-root in-box UID is
# deliberate Phase-2 work; Phase 1 keeps the rootless namespace as the boundary.
set -eu

workspace=/box/workspace
agent_dir=/box/pi-agent
store=/box/store

mkdir -p "$workspace" "$agent_dir" "$store"

# Seed only absent files. A restarted box must keep the agent's own changes.
if [ ! -f "$agent_dir/settings.json" ]; then
  cp /opt/box-defaults/pi-agent/settings.json "$agent_dir/settings.json"
fi
if [ ! -f "$workspace/AGENTS.md" ]; then
  cp /opt/box-defaults/workspace/AGENTS.md "$workspace/AGENTS.md"
fi
if [ ! -f "$workspace/MEMORY.md" ]; then
  cp /opt/box-defaults/workspace/MEMORY.md "$workspace/MEMORY.md"
fi

# The dedicated credential is mounted read-only directly at auth.json. Pi's
# lock file lives beside it in the writable agent volume. No copy is made and no
# refresh is promised for this static API key.
if [ ! -f "$agent_dir/auth.json" ] || [ ! -r "$agent_dir/auth.json" ]; then
  echo "box: missing readable read-only auth bind at $agent_dir/auth.json" >&2
  exit 1
fi

exec /usr/local/bin/box-supervisor
