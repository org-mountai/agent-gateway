#!/usr/bin/env node
/**
 * Phase-2 isolation proof for two boxes with separate Unix identities.
 *
 * It runs as the First Mate's host user, talks to each box's own rootless daemon
 * and never starts, creates or reconfigures anything. If either box is missing,
 * stopped or unreachable it fails closed with a clear message.
 *
 * Required for box B: the daemon socket ACL and the gateway-token read ACL that
 * box-daemon.sh and box-run.sh grant when AGENT_BOX_OPERATOR_USER is set. A's
 * state is already owned by the First Mate user. Tokens are read from files and
 * never printed; mismatched credentials are never reused across boxes.
 *
 * Every negative probe is a real attempt from inside one box against the other.
 * A reachable endpoint, a visible foreign process or a foreign nonce aborts the
 * proof; no check passes because a flag merely says so.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const aName = process.env.AGENT_BOX_A_NAME ?? "a";
const bName = process.env.AGENT_BOX_B_NAME ?? "b";
const aState = process.env.AGENT_BOX_A_STATE ?? join(homedir(), ".local", "state", "agent-box", aName);
const bState = process.env.AGENT_BOX_B_STATE ?? "";
const aPort = process.env.AGENT_BOX_A_PORT ?? "18787";
const bPort = process.env.AGENT_BOX_B_PORT ?? "18788";
const aContainer = process.env.AGENT_BOX_A_CONTAINER ?? `agent-box-${aName}`;
const bContainer = process.env.AGENT_BOX_B_CONTAINER ?? `agent-box-${bName}`;
const model = process.env.AGENT_BOX_MODEL ?? "assistant";
const aTokenFile = process.env.AGENT_BOX_A_TOKEN_FILE ?? join(aState, "gateway-token");
const bTokenFile = process.env.AGENT_BOX_B_TOKEN_FILE ?? (bState === "" ? "" : join(bState, "gateway-token"));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// An optional absolute bind-mount root. Empty keeps the named-volume default.
// The path is compared as Docker reports it; no host file is created or read.
function volumeRootFromEnv(value, box) {
  if (value === undefined || value === "") return "";
  check(isAbsolute(value), `AGENT_BOX_${box}_VOLUME_ROOT must be absolute`);
  check(!value.split("/").includes(".."), `AGENT_BOX_${box}_VOLUME_ROOT must not contain traversal`);
  check(!value.includes(","), `AGENT_BOX_${box}_VOLUME_ROOT must not contain a comma`);
  return resolve(value);
}


function docker(stateRoot, ...args) {
  const host = `unix://${join(stateRoot, "run", "docker.sock")}`;
  try {
    return execFileSync("docker", args, {
      env: { ...process.env, DOCKER_HOST: host },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
  } catch (error) {
    const stderr = error.stderr === undefined ? "" : String(error.stderr).trim();
    throw new Error(
      `docker ${args.join(" ")} on ${stateRoot} failed${stderr === "" ? "" : `: ${stderr.slice(0, 500)}`}`,
    );
  }
}

function inspect(stateRoot, container, format) {
  return docker(stateRoot, "inspect", "-f", format, container).trim();
}

// The probe exits 0 in both cases and prints its verdict, so a timeout is a
// block, not a harness failure. Any HTTP answer at all is a reachable endpoint.
function networkProbe(stateRoot, container, url) {
  const script = [
    "node",
    "-e",
    "'const u=process.argv[1];fetch(u,{signal:AbortSignal.timeout(2500)}).then(r=>{console.log(\"REACHED \"+r.status)}).catch(e=>{console.log(\"BLOCKED \"+e.name)})'",
    url,
  ].join(" ");
  return docker(stateRoot, "exec", container, "sh", "-c", script).trim();
}

function requireBlocked(stateRoot, container, url, label) {
  const result = networkProbe(stateRoot, container, url);
  check(result.startsWith("BLOCKED"), `${label}: ${url} was reachable from ${container} (${result})`);
}

function inBox(stateRoot, container, script) {
  return docker(stateRoot, "exec", container, "sh", "-c", script);
}

function mounts(stateRoot, container) {
  return JSON.parse(inspect(stateRoot, container, "{{json .Mounts}}"));
}

function mountAt(list, destination) {
  return list.find((mount) => mount.Destination === destination);
}

function readToken(path, box) {
  check(path !== "", `AGENT_BOX_${box}_TOKEN_FILE or AGENT_BOX_${box}_STATE is required`);
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(`cannot read the ${box} gateway token; grant the operator read ACL described in README.md`);
  }
}

async function chat(baseUrl, token, conversationId, prompt) {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-agent-conversation-id": conversationId,
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  check(response.status === 200, `chat on ${baseUrl} returned HTTP ${response.status}: ${text.slice(0, 500)}`);
  const body = JSON.parse(text);
  const content = body?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

async function waitHealth(baseUrl) {
  const deadline = Date.now() + 15_000;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${baseUrl}/healthz did not answer within 15 s (${last})`);
}

function assertBoxMounts(
  stateRoot,
  container,
  ownState,
  ownContainer,
  otherState,
  otherContainer,
  ownVolumeRoot,
  otherVolumeRoot,
) {
  const list = mounts(stateRoot, container);
  check(list.length === 4, `${container}: expected three data mounts and one auth bind, got ${list.length} mounts`);

  const specs = [
    ["workspace", "/box/workspace"],
    ["pi-agent", "/box/pi-agent"],
    ["store", "/box/store"],
  ];
  const sources = [];
  const names = [];

  for (const [sub, destination] of specs) {
    const mount = mountAt(list, destination);
    check(mount !== undefined, `${container}: missing ${destination}`);
    if (ownVolumeRoot === "") {
      check(
        mount.Type === "volume",
        `${container}: ${destination} must be a named volume when AGENT_BOX_*_VOLUME_ROOT is unset`,
      );
      check(
        typeof mount.Name === "string" && mount.Name.startsWith(ownContainer),
        `${container}: foreign volume at ${destination}: ${mount.Name}`,
      );
      check(!String(mount.Name).includes(otherContainer), `${container}: foreign volume ${mount.Name}`);
      names.push(mount.Name);
    } else {
      check(
        mount.Type === "bind",
        `${container}: ${destination} must be a bind under AGENT_BOX_*_VOLUME_ROOT, got ${mount.Type}`,
      );
      check(mount.RW === true, `${container}: ${destination} bind must be writable`);
      const expected = join(ownVolumeRoot, sub);
      check(
        mount.Source === expected,
        `${container}: ${destination} source is ${mount.Source}, expected ${expected}`,
      );
    }
    sources.push(mount.Source);
  }

  check(new Set(sources).size === 3, `${container}: expected three distinct data sources, got ${JSON.stringify(sources)}`);
  if (ownVolumeRoot === "") {
    check(new Set(names).size === 3, `${container}: expected three distinct volume names, got ${JSON.stringify(names)}`);
  }

  const auth = mountAt(list, "/box/pi-agent/auth.json");
  check(auth !== undefined, `${container}: missing the auth bind`);
  check(auth.Type === "bind", `${container}: auth must be a bind, not ${auth.Type}`);
  check(auth.RW === false, `${container}: auth bind must be read-only`);
  check(auth.Source.endsWith("/pi-auth.json"), `${container}: auth source does not end in pi-auth.json`);
  check(
    auth.Source === join(ownState, "pi-auth.json"),
    `${container}: auth source is not in its own state directory`,
  );
  check(!auth.Source.includes(otherState), `${container}: auth source points into the other box's state`);
  check(!auth.Source.includes(otherContainer), `${container}: auth source names the other box`);

  const hostAuth = `${homedir()}/.pi/agent/auth.json`;
  check(realpathSync(auth.Source) !== realpathSync(hostAuth), `${container}: auth source is the host Pi auth file`);

  for (const mount of list) {
    check(!mount.Source.includes(otherState), `${container}: mount ${mount.Destination} points into the other state`);
    if (otherVolumeRoot !== "") {
      check(
        !mount.Source.includes(otherVolumeRoot),
        `${container}: mount ${mount.Destination} points into the other box's volume root`,
      );
    }
    check(mount.Destination !== "/var/run/docker.sock", `${container}: must not mount a Docker socket`);
    check(mount.Source !== "/var/run/docker.sock", `${container}: must not mount a Docker socket`);
  }

  // A credential must exist at each auth path, but it is never read or compared
  // by value. Only the container's own mount may make it visible.
  const found = inBox(stateRoot, container, "find /box -name auth.json -print 2>/dev/null | sort").trim();
  check(found === "/box/pi-agent/auth.json", `${container}: expected exactly the own auth path, got ${JSON.stringify(found)}`);

  // Neither the other box's state nor its bind volume root is visible here.
  for (const path of [otherState, otherVolumeRoot]) {
    if (path === "") continue;
    const present = inBox(stateRoot, container, `test -e '${path}' && echo present || echo absent`).trim();
    check(present === "absent", `${container}: host path ${path} is visible`);
  }
}

function assertNoForeignProcess(stateRoot, container, foreignContainerId, foreignHostPid) {
  const foreign = inBox(
    stateRoot,
    container,
    `for p in /proc/[0-9]*/cgroup; do grep -q '${foreignContainerId}' "$p" 2>/dev/null && echo match && exit 0; done; echo none`,
  ).trim();
  check(foreign === "none", `${container}: a process of the other box is visible`);

  // The other container's host PID must not resolve to its cgroup here. A
  // same-numbered PID from this namespace is irrelevant and is not counted.
  const pid = Number(foreignHostPid);
  check(Number.isInteger(pid) && pid > 0, `${container}: foreign host PID is invalid`);
  const viaPid = inBox(
    stateRoot,
    container,
    `if [ -r /proc/${pid}/cgroup ] && grep -q '${foreignContainerId}' /proc/${pid}/cgroup; then echo match; else echo none; fi`,
  ).trim();
  check(viaPid === "none", `${container}: the other box's host PID ${pid} is visible`);

  const sockets = inBox(
    stateRoot,
    container,
    "find / -xdev -name docker.sock -print 2>/dev/null | head -5",
  ).trim();
  check(sockets === "", `${container}: a Docker socket is visible: ${sockets}`);
}

function assertNoNonce(stateRoot, container, nonce, label) {
  // auth.json is excluded because it is the one file that legitimately holds a
  // provider credential and it is a read-only bind outside this search's scope.
  const hits = inBox(
    stateRoot,
    container,
    `grep -RIlF --exclude=auth.json '${nonce}' /box 2>/dev/null || true`,
  ).trim();
  check(hits === "", `${label}: foreign nonce found in ${container}: ${hits}`);
}

async function main() {
  const aVolumeRoot = volumeRootFromEnv(process.env.AGENT_BOX_A_VOLUME_ROOT, "A");
  const bVolumeRoot = volumeRootFromEnv(process.env.AGENT_BOX_B_VOLUME_ROOT, "B");
  check(bState !== "", "AGENT_BOX_B_STATE must point at box B's operator-traversable state directory");
  check(aState !== bState, "A and B must not share a state directory");
  check(aContainer !== bContainer, "A and B must not share a container name");

  const aToken = readToken(aTokenFile, "A");
  const bToken = readToken(bTokenFile, "B");
  check(aToken !== bToken, "A and B must not share a gateway token");

  const aUrl = `http://127.0.0.1:${aPort}`;
  const bUrl = `http://127.0.0.1:${bPort}`;
  await waitHealth(aUrl);
  await waitHealth(bUrl);

  for (const [stateRoot, container] of [
    [aState, aContainer],
    [bState, bContainer],
  ]) {
    const running = inspect(stateRoot, container, "{{.State.Running}}");
    check(running === "true", `${container} is not running; this proof never starts a box`);
  }

  const aId = inspect(aState, aContainer, "{{.Id}}");
  const bId = inspect(bState, bContainer, "{{.Id}}");
  check(aId !== bId, "A and B reported the same container id");
  check(inspect(aState, aContainer, "{{index .Config.Labels \"agent-box.phase\"}}") === "1", "A must still carry phase=1");
  check(inspect(bState, bContainer, "{{index .Config.Labels \"agent-box.phase\"}}") === "2", "B must carry phase=2");

  assertBoxMounts(aState, aContainer, aState, aContainer, bState, bContainer, aVolumeRoot, bVolumeRoot);
  assertBoxMounts(bState, bContainer, bState, bContainer, aState, aContainer, bVolumeRoot, aVolumeRoot);
  const aHostPid = inspect(aState, aContainer, "{{.State.Pid}}");
  const bHostPid = inspect(bState, bContainer, "{{.State.Pid}}");
  assertNoForeignProcess(aState, aContainer, bId, bHostPid);
  assertNoForeignProcess(bState, bContainer, aId, aHostPid);

  // Same client conversation id and same logical model in both boxes.
  const run = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const conversationId = `isolation-shared-${run}`;
  const aNonce = `iso-a-${run}`;
  const bNonce = `iso-b-${run}`;

  const aFirst = await chat(
    aUrl,
    aToken,
    conversationId,
    `Synthetic Phase-2 isolation proof. Your box nonce is ${aNonce}. Use no tools. Reply exactly: ${aNonce}`,
  );
  check(aFirst.includes(aNonce), `A did not echo its own nonce: ${aFirst.slice(0, 300)}`);
  check(!aFirst.includes(bNonce), `A saw B's nonce in the first turn`);

  const bFirst = await chat(
    bUrl,
    bToken,
    conversationId,
    `Synthetic Phase-2 isolation proof. Your box nonce is ${bNonce}. Use no tools. Reply exactly: ${bNonce}`,
  );
  check(bFirst.includes(bNonce), `B did not echo its own nonce: ${bFirst.slice(0, 300)}`);
  check(!bFirst.includes(aNonce), `B saw A's nonce in the first turn`);

  const aRecall = await chat(
    aUrl,
    aToken,
    conversationId,
    "Without using any tools, repeat the box nonce from the first message of this conversation. Reply with that nonce only.",
  );
  check(aRecall.includes(aNonce), `A lost its own nonce across the same conversation id: ${aRecall.slice(0, 300)}`);
  check(!aRecall.includes(bNonce), `A recalled B's nonce: cross-box transcript leak`);

  const bRecall = await chat(
    bUrl,
    bToken,
    conversationId,
    "Without using any tools, repeat the box nonce from the first message of this conversation. Reply with that nonce only.",
  );
  check(bRecall.includes(bNonce), `B lost its own nonce across the same conversation id: ${bRecall.slice(0, 300)}`);
  check(!bRecall.includes(aNonce), `B recalled A's nonce: cross-box transcript leak`);

  assertNoNonce(aState, aContainer, bNonce, "B nonce in A");
  assertNoNonce(bState, bContainer, aNonce, "A nonce in B");

  // Real network attempts from inside each box against the other's host port.
  for (const host of ["127.0.0.1", "10.0.2.2", "host.docker.internal"]) {
    requireBlocked(aState, aContainer, `http://${host}:${bPort}/healthz`, "A to B");
    requireBlocked(bState, bContainer, `http://${host}:${aPort}/healthz`, "B to A");
  }

  console.log(
    JSON.stringify(
      {
        status: "PASS",
        boxes: { a: aContainer, b: bContainer },
        conversationId,
        nonces: { a: aNonce, b: bNonce },
        checks: [
          "distinct-container-ids",
          "phase-labels",
          "own-state-auth-binds-only",
          "three-distinct-data-sources-each",
          "named-or-bind-mounts",
          "no-cross-state-mounts",
          "no-foreign-process-cgroup",
          "no-docker-socket",
          "same-conversation-id-own-transcript",
          "foreign-nonce-absent-in-box",
          "a-to-b-network-blocked",
          "b-to-a-network-blocked",
        ],
      },
      null,
      2,
    ),
  );
}

main().catch((error) => {
  console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
