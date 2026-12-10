/**
 * Static contract for the Phase-1 box template.
 *
 * These tests do not need Docker. They keep the reproducible parts honest:
 * pinned versions, separated paths, hardening flags and the absence of secret
 * values. Runtime behavior is measured by `deploy/box/box-smoke.mjs` once the
 * rootless host prerequisites exist.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const box = new URL("../deploy/box/", import.meta.url);
const read = (name: string): string => readFileSync(new URL(name, box), "utf8");

test("Dockerfile pins Node 24.21.0 and Pi 1.7.0", () => {
  const dockerfile = read("Dockerfile");
  assert.match(dockerfile, /FROM node:24\.21\.0-bookworm-slim@sha256:[0-9a-f]{64}/);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /test "\$\(node --version\)" = "v24\.21\.0"/);
  assert.match(dockerfile, /p\.version!=='1\.7\.0'/);
  assert.match(dockerfile, /COPY deploy\/box\/pi-agent-defaults \/opt\/box-defaults\/pi-agent/);
  assert.match(dockerfile, /COPY deploy\/box\/workspace \/opt\/box-defaults\/workspace/);
  assert.ok(!dockerfile.includes("./opt/box-defaults"), "defaults must not land under /app/opt");
});

test("run script separates workspace, agent config, store and secret", () => {
  const run = read("box-run.sh");
  for (const expected of [
    "PI_NATIVE_CWD=/box/workspace",
    "AGENT_GATEWAY_HOST=0.0.0.0",
    "PI_NATIVE_AGENT_DIR=/box/pi-agent",
    "PI_STORE_DIR=/box/store",
    "dst=/box/workspace",
    "dst=/box/pi-agent",
    "dst=/box/store",
    "dst=/box/pi-agent/auth.json,readonly",
  ]) {
    assert.ok(run.includes(expected), `box-run.sh must contain ${expected}`);
  }
  assert.ok(!run.includes("/run/secrets"), "there must be no separate secret mount");
  assert.ok(!run.includes("PI_STORE_DIR=/box/workspace"), "store must not be inside the workspace");
});

test("run script enforces the Phase-1 hardening flags with A-compatible defaults", () => {
  const run = read("box-run.sh");
  for (const expected of [
    "--read-only",
    "--cap-drop ALL",
    "--security-opt no-new-privileges:true",
    '--pids-limit "$pids_limit"',
    '--memory "$memory"',
    '--cpus "$cpus"',
    '--tmpfs /tmp:rw,noexec,nosuid,nodev,size=$tmpfs_size',
    '"${bind}:${port}:8787"',
    "--network bridge",
  ]) {
    assert.ok(run.includes(expected), `box-run.sh must contain ${expected}`);
  }
  for (const defaultValue of [
    "name=${AGENT_BOX_NAME:-a}",
    "port=${AGENT_BOX_PORT:-18787}",
    "phase=${AGENT_BOX_PHASE:-1}",
    "memory=${AGENT_BOX_MEMORY:-512m}",
    "cpus=${AGENT_BOX_CPUS:-1.0}",
    "pids_limit=${AGENT_BOX_PIDS_LIMIT:-256}",
    "tmpfs_size=${AGENT_BOX_TMPFS_SIZE:-128m}",
    "turn_timeout_ms=${AGENT_BOX_TURN_TIMEOUT_MS:-120000}",
    "bind=${AGENT_BOX_BIND:-127.0.0.1}",
  ]) {
    assert.ok(run.includes(defaultValue), `box-run.sh must keep ${defaultValue}`);
  }
  assert.ok(run.includes("AGENT_GATEWAY_REQUEST_TIMEOUT_MS=$turn_timeout_ms"), "the turn budget must reach the gateway");
  // The published port stays loopback-only by default; a tailnet address is an
  // explicit choice and 0.0.0.0 is never accepted.
  assert.ok(
    run.includes("case \"$bind\" in") && run.includes("127.0.0.1|100.*)"),
    "box-run.sh must allow only loopback or a 100.x tailnet bind address",
  );
  assert.ok(run.includes('--label "agent-box.phase=$phase"'), "the phase label must be explicit");
  for (const forbidden of ["/var/run/docker.sock", "--network host", "--privileged", "--storage-opt size"]) {
    assert.ok(!run.includes(forbidden), `box-run.sh must not contain ${forbidden}`);
  }
});

test("box B is a parameter set, not a second template", () => {
  const run = read("box-run.sh");
  assert.ok(run.includes("AGENT_BOX_NAME=b"), "the B name must be documented");
  assert.ok(run.includes("AGENT_BOX_PORT=18788"), "the B port must be documented");
  assert.ok(run.includes("AGENT_BOX_STATE"), "B must be able to use its own state directory");
  assert.ok(run.includes("AGENT_BOX_PHASE=2"), "B must carry its own phase");
  // The image stays shared; a second template or a second repo would drift.
  assert.ok(run.includes("agent-gateway-box:phase1"), "A's measured image tag must remain the default");
  assert.ok(run.includes("AGENT_BOX_IMAGE=agent-gateway-box:phase2"), "the B image tag must be documented");
  assert.ok(run.includes("AGENT_BOX_OPERATOR_USER"), "container-level control must be grantable without root");
  assert.ok(run.includes("setfacl"), "the operator grant must be a granular ACL");
  assert.ok(!run.includes("docker group"), "B must not be controlled through a Docker group");

  const readme = read("README.md");
  assert.ok(readme.includes("docker save agent-gateway-box:phase2"), "B must load the Phase-2 image");
  assert.ok(readme.includes("AGENT_BOX_IMAGE=agent-gateway-box:phase2"), "B must run the Phase-2 image");
  assert.ok(readme.includes("agent-gateway-box:phase1"), "A's unchanged Phase-1 image must stay documented");
  assert.ok(read("box-limits.mjs").includes('?? "agent-gateway-box:phase2"'), "the limit proof must target the Phase-2 image");
});

test("optional volume root uses existing binds and preserves named-volume defaults", () => {
  const run = read("box-run.sh");
  for (const expected of [
    "volume_root=${AGENT_BOX_VOLUME_ROOT:-}",
    "AGENT_BOX_VOLUME_ROOT must be an absolute path",
    "AGENT_BOX_VOLUME_ROOT must not contain traversal",
    "AGENT_BOX_VOLUME_ROOT must already contain a real directory",
    "refusing symlinked/traversing volume source",
    "type=bind,src=${volume_root}/workspace,dst=/box/workspace",
    "type=bind,src=${volume_root}/pi-agent,dst=/box/pi-agent",
    "type=bind,src=${volume_root}/store,dst=/box/store",
    "type=volume,src=${container}-workspace,dst=/box/workspace",
    "does not use the AGENT_BOX_VOLUME_ROOT sources",
  ]) {
    assert.ok(run.includes(expected), `box-run.sh must contain ${expected}`);
  }
  assert.ok(!run.includes('mkdir -p "$volume_root"'), "the host volume root must never be created implicitly");
  assert.ok(!run.includes('mkfs'), "the box script must not format a filesystem");

  const readme = read("README.md");
  for (const expected of ["/var/lib/agent-box-b/volumes", "AGENT_BOX_VOLUME_ROOT", "512 MiB", "loopback", "Phase 5"]) {
    assert.ok(readme.includes(expected), `the README must document ${expected}`);
  }
});

test("daemon script is manual, rootless-only and never escalates", () => {
  const daemon = read("box-daemon.sh");
  for (const expected of [
    "dockerd-rootless.sh",
    "newuidmap",
    "newgidmap",
    "slirp4netns",
    "DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns",
    "DOCKER_HOST=\"unix://$runtime_dir/docker.sock\"",
    "--host \"$DOCKER_HOST\"",
    "export PATH=\"/usr/sbin:/sbin:$PATH\"",
    "grep -q rootless",
    "AGENT_BOX_OPERATOR_USER",
    "grant_operator_access",
    "setfacl -d -m",
  ]) {
    assert.ok(daemon.includes(expected), `box-daemon.sh must contain ${expected}`);
  }
  assert.ok(!daemon.includes("sudo"), "the template must not try to escalate privileges");
});

test("box credential is a dedicated file, not the host Pi auth", () => {
  const run = read("box-run.sh");
  assert.ok(
    run.includes('auth_file=${AGENT_BOX_PI_AUTH_FILE:-"$state_root/pi-auth.json"}'),
    "the credential must default to the box state, not the host Pi auth",
  );
  assert.ok(run.includes("resolves to the host Pi auth file"), "the host Pi auth path must be refused");
  assert.ok(run.includes("same file as the host Pi auth"), "a hard link to the host Pi auth file must be refused");
  assert.ok(run.includes("missing dedicated box Pi auth file"), "a missing dedicated credential must fail clearly");
  assert.ok(!run.includes("auth_file=$HOME/.pi/agent/auth.json"), "the host Pi auth file must not be an implicit default");
  const readme = read("README.md");
  assert.ok(readme.includes("AGENT_BOX_PI_AUTH_FILE"));
  assert.match(readme, /dedicated/i);
  assert.ok(readme.includes("host Pi auth file"), "the README must name the isolation rule");
});

test("Pi settings use the measured direct DeepSeek route", () => {
  const settings = JSON.parse(read("pi-agent-defaults/settings.json"));
  assert.equal(settings.defaultProvider, "deepseek");
  assert.equal(settings.defaultModel, "deepseek-chat");
  assert.deepEqual(settings.enabledModels, ["deepseek/deepseek-chat"]);
  assert.ok(!JSON.stringify(settings).includes("mount-ai"), "do not silently switch to a proxy route");
});

test("workspace seed is synthetic and names the isolated paths", () => {
  const agents = read("workspace/AGENTS.md");
  assert.match(agents, /synthetic/i);
  assert.ok(agents.includes("/box/workspace"));
  assert.ok(agents.includes("/box/workspace/MEMORY.md"));
  assert.ok(agents.includes("/box/pi-agent/auth.json"));
  assert.match(agents, /Never read, print, copy, or transmit/);
  const memory = read("workspace/MEMORY.md");
  assert.match(memory, /synthetic/i);
});

test("entrypoint seeds defaults and verifies the direct read-only auth bind", () => {
  const entrypoint = read("entrypoint.sh");
  assert.match(entrypoint, /if \[ ! -f "\$agent_dir\/settings\.json" \]/);
  assert.match(entrypoint, /if \[ ! -f "\$workspace\/AGENTS\.md" \]/);
  assert.match(entrypoint, /missing readable read-only auth bind/);
  assert.match(entrypoint, /if \[ ! -f "\$agent_dir\/auth\.json" \] \|\| \[ ! -r "\$agent_dir\/auth\.json" \]/);
  assert.ok(!entrypoint.includes('cp "$secret"'), "the credential must not be copied into the volume");
  assert.ok(!entrypoint.includes("ln -sfn"), "the credential is a direct bind, not a symlink");
  assert.ok(!entrypoint.includes('rm -f "$agent_dir/auth.json"'), "the entrypoint must not delete the auth bind");
});

test("smoke script covers both restart cases and the required surfaces", () => {
  const smoke = read("box-smoke.mjs");
  for (const expected of [
    "/healthz",
    "/v1/models",
    "/v1/chat/completions",
    "text/event-stream",
    "const errorText = await response.text()",
    "[DONE]",
    "PROOF.txt",
    "MEMORY.md",
    "sha256sum /box/pi-agent/settings.json",
    'docker("restart", container)',
    "StartedAt",
    "process restart",
    "container restart",
    "nodePidBefore",
    "nodePidAfter",
    "waitForNodeRestart",
    "^node src/main.ts",
    "Without using any tools",
    "conversationNonce",
    "workspaceNonce",
    "must not contain the conversation nonce",
    "grep -RIlF",
    "conversation nonce found in workspace files",
  ]) {
    assert.ok(smoke.includes(expected), `box-smoke.mjs must contain ${expected}`);
  }
  assert.ok(!smoke.includes("console.log(token"), "the smoke script must not print the gateway token");
});

test("isolation proof uses real cross-box probes and fails closed", () => {
  const isolation = read("box-isolation.mjs");
  for (const expected of [
    "AGENT_BOX_B_STATE must point",
    "this proof never starts a box",
    "isolation-shared-",
    "A recalled B's nonce",
    "foreign nonce found in",
    "three data mounts and one auth bind",
    "AGENT_BOX_B_VOLUME_ROOT",
    "volumeRootFromEnv",
    "mount.Type === \"bind\"",
    "AGENT_BOX_*_VOLUME_ROOT is unset",
    "other box's volume root",
    "named-or-bind-mounts",
    "auth source is the host Pi auth file",
    "find / -xdev -name docker.sock",
    "/proc/[0-9]*/cgroup",
    "the other box's host PID",
    "10.0.2.2",
    "host.docker.internal",
    "A to B",
    "B to A",
    "A and B must not share a gateway token",
  ]) {
    assert.ok(isolation.includes(expected), `box-isolation.mjs must contain ${expected}`);
  }
  for (const forbidden of ['docker("run"', 'docker("start"', 'docker("create"', "console.log(token"]) {
    assert.ok(!isolation.includes(forbidden), `box-isolation.mjs must not contain ${forbidden}`);
  }
});

test("limit proof triggers each enforceable cap and names the disk blocker", () => {
  const limits = read("box-limits.mjs");
  for (const expected of [
    "AGENT_BOX_STATE must point",
    "nr_throttled",
    "oom_kill",
    "pids.events",
    "No space left",
    "status=$?",
    "exit $status",
    "result.status !== null && result.status !== 0",
    "dockerTry",
    "status=504",
    "has_timeout=true",
    "request_timeout",
    "AGENT_GATEWAY_REQUEST_TIMEOUT_MS=300",
    "PASS-WITH-OPEN-DISK-BLOCKER",
    "AGENT_BOX_VOLUME_ROOT",
    "assertVolumeRootMounts",
    "count=600",
    "conv=fsync",
    "agent-box-disk-test",
    "persistentDisk",
    "ENFORCED",
    "otherPathsWritable",
    "512 MiB filesystem",
    "NOT ENFORCED",
    "storage-opt size",
    'docker("rm", "-f", fixture)',
    "box-timeout-fixture.mjs",
  ]) {
    assert.ok(limits.includes(expected), `box-limits.mjs must contain ${expected}`);
  }
  const fixture = read("box-timeout-fixture.mjs");
  assert.ok(fixture.includes("setTimeout"), "the stub must delay the upstream response");
  assert.ok(fixture.includes("18789"), "the stub must listen on its own loopback port");
  for (const forbidden of ["sk-", "DEEPSEEK_API_KEY", "MOUNT_AI_API_KEY"]) {
    assert.ok(!fixture.includes(forbidden), `the stub must not contain ${forbidden}`);
  }
});

test("box template contains no obvious provider credential values", () => {
  const files = [
    "Dockerfile",
    "entrypoint.sh",
    "supervisor.sh",
    "box-daemon.sh",
    "box-run.sh",
    "box-smoke.mjs",
    "box-isolation.mjs",
    "box-limits.mjs",
    "box-timeout-fixture.mjs",
    "pi-agent-defaults/settings.json",
    "workspace/AGENTS.md",
    "workspace/MEMORY.md",
    "README.md",
  ];
  for (const file of files) {
    const content = read(file);
    assert.ok(!/sk-[A-Za-z0-9_-]{8,}/.test(content), `${file} must not contain an API-key-shaped value`);
    assert.ok(!/DEEPSEEK_API_KEY\s*=/.test(content), `${file} must not contain a provider key assignment`);
    assert.ok(!/MOUNT_AI_API_KEY\s*=/.test(content), `${file} must not contain a provider key assignment`);
  }
});
