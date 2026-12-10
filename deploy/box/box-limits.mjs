#!/usr/bin/env node
/**
 * Phase-2 limit proof for box B.
 *
 * Two kinds of checks, both real:
 *   1. The running box B is inspected for the limits Docker actually applied,
 *      then CPU, RAM, PID and /tmp-space limits are *triggered* from inside B.
 *   2. A throwaway gateway container on B's own daemon runs against a deliberately
 *      slow local stub; its 300 ms turn budget must produce HTTP 504 twice (JSON
 *      and SSE). The container is removed afterwards.
 *
 * There is deliberately no write to A. Without AGENT_BOX_VOLUME_ROOT the old
 * open-blocker report is kept. With it, the three Docker mounts must be binds
 * under exactly that root, and a real 600 MiB write into /box/workspace must hit
 * the 512 MiB ext4-loopback limit before B is checked healthy again. The test
 * file is removed in a finally block; no host path is written.
 *
 * Run as the First Mate operator with the socket ACL from box-daemon.sh. The
 * script needs no gateway token and prints none.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const name = process.env.AGENT_BOX_NAME ?? "b";
const stateRoot = process.env.AGENT_BOX_STATE ?? "";
const container = process.env.AGENT_BOX_CONTAINER ?? `agent-box-${name}`;
const image = process.env.AGENT_BOX_IMAGE ?? "agent-gateway-box:phase2";
const fixtureSource = fileURLToPath(new URL("box-timeout-fixture.mjs", import.meta.url));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function docker(...args) {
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
    throw new Error(`docker ${args.join(" ")} failed${stderr === "" ? "" : `: ${stderr.slice(0, 500)}`}`);
  }
}

function dockerTry(...args) {
  const host = `unix://${join(stateRoot, "run", "docker.sock")}`;
  const result = spawnSync("docker", args, {
    env: { ...process.env, DOCKER_HOST: host },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function inspect(format) {
  return docker("inspect", "-f", format, container).trim();
}

function volumeRootFromEnv(value) {
  if (value === undefined || value === "") return "";
  check(isAbsolute(value), "AGENT_BOX_VOLUME_ROOT must be absolute");
  check(!value.split("/").includes(".."), "AGENT_BOX_VOLUME_ROOT must not contain traversal");
  check(!value.includes(","), "AGENT_BOX_VOLUME_ROOT must not contain a comma");
  return resolve(value);
}

function inBox(script) {
  return docker("exec", container, "sh", "-c", script);
}

function numberFrom(text, key) {
  const match = text.match(new RegExp(`^${key} (\\d+)$`, "m"));
  return match === null ? 0 : Number(match[1]);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitContainerHealth(target, port = 8787, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      inBox(
        `node -e 'fetch("http://127.0.0.1:${port}/healthz",{signal:AbortSignal.timeout(1500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'`,
      );
      return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  throw new Error(`${target} did not answer /healthz within ${timeoutMs} ms (${last})`);
}

function assertVolumeRootMounts(volumeRoot) {
  const list = JSON.parse(inspect("{{json .Mounts}}"));
  for (const [sub, destination] of [
    ["workspace", "/box/workspace"],
    ["pi-agent", "/box/pi-agent"],
    ["store", "/box/store"],
  ]) {
    const mount = list.find((entry) => entry.Destination === destination);
    check(mount !== undefined, `${container}: missing ${destination}`);
    check(mount.Type === "bind", `${container}: ${destination} is ${mount.Type}, not a bind under the volume root`);
    check(mount.RW === true, `${container}: ${destination} bind is not writable`);
    const expected = join(volumeRoot, sub);
    check(mount.Source === expected, `${container}: ${destination} source is ${mount.Source}, expected ${expected}`);
  }
  const auth = list.find((entry) => entry.Destination === "/box/pi-agent/auth.json");
  check(auth !== undefined && auth.Type === "bind" && auth.RW === false, `${container}: auth bind is missing or writable`);
}

function requireLimit(volumeRoot) {
  check(stateRoot !== "", "AGENT_BOX_STATE must point at box B's operator-traversable state directory");
  check(docker("inspect", "-f", "{{.State.Running}}", container).trim() === "true", `${container} is not running`);
  check(docker("image", "inspect", image).length > 0, `image ${image} is not loaded on B's daemon`);

  const memory = Number(inspect("{{.HostConfig.Memory}}"));
  const nanoCpus = Number(inspect("{{.HostConfig.NanoCpus}}"));
  const pids = Number(inspect("{{.HostConfig.PidsLimit}}"));
  const readonly = inspect("{{.HostConfig.ReadonlyRootfs}}");
  check(memory === 536_870_912, `${container}: expected 512 MiB, got ${memory}`);
  check(nanoCpus === 1_000_000_000, `${container}: expected 1 CPU, got ${nanoCpus}`);
  check(pids === 256, `${container}: expected 256 PIDs, got ${pids}`);
  check(readonly === "true", `${container}: root filesystem is not read-only`);

  check(inBox("cat /sys/fs/cgroup/memory.max").trim() === "536870912", `${container}: memory.max mismatch`);
  check(inBox("cat /sys/fs/cgroup/pids.max").trim() === "256", `${container}: pids.max mismatch`);
  check(
    /^100000 100000$/.test(inBox("cat /sys/fs/cgroup/cpu.max").trim()),
    `${container}: cpu.max does not show a one-CPU quota`,
  );

  const tmpfs = inspect('{{json .HostConfig.Tmpfs}}');
  check(tmpfs.includes("size=128m"), `${container}: /tmp tmpfs cap is not 128m: ${tmpfs}`);
  const df = inBox("df -m /tmp | tail -1");
  const size = Number(df.trim().split(/\s+/)[1]);
  check(size === 128, `${container}: /tmp reports ${size} MiB, expected 128`);

  if (volumeRoot !== "") assertVolumeRootMounts(volumeRoot);
  return { memory, nanoCpus, pids, tmpfs, ...(volumeRoot === "" ? {} : { volumeRoot }) };
}

async function triggerCpu() {
  const before = numberFrom(inBox("cat /sys/fs/cgroup/cpu.stat"), "nr_throttled");
  const started = Date.now();
  // Six busy loops against a one-CPU quota. `timeout` bounds them to four seconds.
  inBox(
    "i=0; while [ $i -lt 6 ]; do timeout 4 sh -c 'while :; do :; done' & i=$((i+1)); done; wait; echo done",
  );
  const after = numberFrom(inBox("cat /sys/fs/cgroup/cpu.stat"), "nr_throttled");
  const periods = numberFrom(inBox("cat /sys/fs/cgroup/cpu.stat"), "nr_periods");
  check(after > before, `CPU limit was not throttled (nr_throttled ${before} -> ${after})`);
  return { before, after, periods, wallMs: Date.now() - started };
}

function triggerMemoryOom() {
  const before = numberFrom(inBox("cat /sys/fs/cgroup/memory.events"), "oom_kill");
  let result;
  try {
    result = inBox(
      "node -e 'const c=[];for(let i=0;i<48;i++){c.push(Buffer.alloc(16*1024*1024,1))};console.log(\"allocated\")'",
    );
  } catch (error) {
    result = `killed: ${error instanceof Error ? error.message.slice(0, 200) : String(error)}`;
  }
  const after = numberFrom(inBox("cat /sys/fs/cgroup/memory.events"), "oom_kill");
  check(after > before, `memory limit was not triggered by the allocation (oom_kill ${before} -> ${after})`);
  check(result.includes("killed") || !result.includes("allocated"), "the 768 MiB allocation unexpectedly succeeded");
  return { before, after, result: result.slice(0, 200) };
}

function triggerPids() {
  const before = numberFrom(inBox("cat /sys/fs/cgroup/pids.events"), "max");
  let output = "";
  try {
    output = inBox(
      "n=0; failures=0; while [ $n -lt 300 ]; do if sleep 2 & then :; else failures=$((failures+1)); fi; n=$((n+1)); done; wait; echo attempted=$n failures=$failures",
    ).trim();
  } catch (error) {
    // A shell that cannot fork may exit instead of finishing the loop; the
    // cgroup counter below is the authoritative evidence either way.
    output = error instanceof Error ? error.message : String(error);
  }
  const after = numberFrom(inBox("cat /sys/fs/cgroup/pids.events"), "max");
  const failures = Number((output.match(/failures=(\d+)/) ?? [])[1] ?? 0);
  check(after > before, `pids.events max did not increase (${before} -> ${after})`);
  return { before, after, failures, evidence: output.slice(0, 200) };
}

function triggerTmpfs() {
  // Preserve dd's status: a trailing `rm` must not turn a real ENOSPC into 0.
  // The cleanup still runs, then the shell exits with dd's status.
  const result = dockerTry(
    "exec",
    container,
    "sh",
    "-c",
    "dd if=/dev/zero of=/tmp/box-limit.bin bs=1M count=256 2>&1; status=$?; rm -f /tmp/box-limit.bin; exit $status",
  );
  const output = `${result.stdout}${result.stderr}`.trim();
  check(
    result.status !== null && result.status !== 0,
    `the 256 MiB write exited ${result.status} instead of failing: ${output.slice(0, 500)}`,
  );
  check(
    /No space left on device|Disk quota exceeded/i.test(output),
    `the /tmp write failed without a clear ENOSPC: ${output.slice(0, 500)}`,
  );
  const after = inBox("rm -f /tmp/box-limit.bin; df -m /tmp | tail -1").trim();
  return { status: result.status, evidence: "ENOSPC at 128 MiB tmpfs", output: output.slice(0, 300), df: after };
}

async function triggerTurnTimeout() {
  const suffix = randomBytes(4).toString("hex");
  const fixture = `agent-box-${name}-timeout-${suffix}`;
  const fixtureToken = `fixture-token-${suffix}`;
  // The daemon runs as box B, which cannot read the repository under the First
  // Mate's home. A world-readable, non-secret copy in /tmp is the bind source.
  const tempDir = mkdtempSync(join(tmpdir(), "agent-box-limits-"));
  const fixtureFile = join(tempDir, "box-timeout-fixture.mjs");
  copyFileSync(fixtureSource, fixtureFile);
  chmodSync(tempDir, 0o755);
  chmodSync(fixtureFile, 0o644);
  try {
    docker(
      "run", "-d",
      "--name", fixture,
      "--network", "none",
      "--read-only",
      "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=64m",
      "--cap-drop", "ALL",
      "--security-opt", "no-new-privileges:true",
      "--pids-limit", "64",
      "--memory", "256m",
      "--cpus", "0.5",
      "--entrypoint", "sh",
      "--mount", `type=bind,src=${fixtureFile},dst=/fixture.mjs,readonly`,
      "--env", "AGENT_GATEWAY_RUNTIME=pi",
      "--env", `AGENT_GATEWAY_TOKEN=${fixtureToken}`,
      "--env", "AGENT_GATEWAY_HOST=127.0.0.1",
      "--env", "AGENT_GATEWAY_PORT=8787",
      "--env", "AGENT_GATEWAY_MODELS=assistant",
      "--env", "AGENT_GATEWAY_REQUEST_TIMEOUT_MS=300",
      "--env", "PI_MODEL_ID=stub",
      "--env", "PI_BASE_URL=http://127.0.0.1:18789/v1",
      "--env", "PI_API_KEY=fixture-upstream-key",
      "--env", "PI_STORE_DIR=/tmp/pi-store",
      "--env", "PI_SYSTEM_PROMPT=Answer briefly.",
      "--workdir", "/app",
      image,
      "-c", "mkdir -p /tmp/pi-store; node /fixture.mjs & exec node src/main.ts",
    );

    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        docker(
          "exec", fixture, "node", "-e",
          'fetch("http://127.0.0.1:8787/healthz",{signal:AbortSignal.timeout(1500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))',
        );
        ready = true;
        break;
      } catch {
        await sleep(250);
      }
    }
    check(ready, "timeout fixture gateway did not become healthy");

    const probe = (stream) => {
      const body = JSON.stringify({
        model: "assistant",
        stream,
        messages: [{ role: "user", content: "Wait longer than the turn budget." }],
      });
      const client = stream
        ? `fetch("http://127.0.0.1:8787/v1/chat/completions",{method:"POST",headers:{authorization:"Bearer ${fixtureToken}","content-type":"application/json"},body:${JSON.stringify(body)},signal:AbortSignal.timeout(5000)}).then(async r=>{const t=await r.text();console.log("status="+r.status+" has_timeout="+t.includes("request_timeout")+" done="+t.includes("[DONE]"))}).catch(e=>{console.log("client-error="+e.name)})`
        : `fetch("http://127.0.0.1:8787/v1/chat/completions",{method:"POST",headers:{authorization:"Bearer ${fixtureToken}","content-type":"application/json"},body:${JSON.stringify(body)},signal:AbortSignal.timeout(5000)}).then(async r=>{const t=await r.text();console.log("status="+r.status+" body="+t.slice(0,200))}).catch(e=>{console.log("client-error="+e.name)})`;
      return docker("exec", fixture, "node", "-e", client).trim();
    };

    const json = probe(false);
    const sse = probe(true);
    check(json.includes("status=504") && json.includes("request_timeout"), `JSON turn did not hit the 300 ms budget: ${json}`);
    check(
      sse.includes("status=200") && sse.includes("has_timeout=true") && sse.includes("done=true"),
      `SSE turn did not end with a request_timeout frame after 300 ms: ${sse}`,
    );
    return { json, sse, timeoutMs: 300 };
  } finally {
    try {
      docker("rm", "-f", fixture);
    } catch {
      // A missing fixture is already the desired end state.
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function triggerPersistentDisk(volumeRoot) {
  const nonce = randomBytes(4).toString("hex");
  const file = `/box/workspace/agent-box-disk-test-${Date.now()}-${nonce}.bin`;
  let result;
  let cleanup;
  try {
    // 600 MiB against a 512 MiB filesystem. `timeout` bounds a hang; fsync makes
    // the filesystem report allocation failure before the command returns.
    result = dockerTry(
      "exec",
      container,
      "sh",
      "-c",
      `timeout 90 dd if=/dev/zero of='${file}' bs=1M count=600 conv=fsync 2>&1; status=$?; exit $status`,
    );
  } finally {
    cleanup = dockerTry("exec", container, "sh", "-c", `rm -f '${file}'; test ! -e '${file}'`);
  }

  const output = `${result.stdout}${result.stderr}`.trim();
  check(cleanup.status === 0, `persistent disk test file was not removed: ${cleanup.stderr.slice(0, 300)}`);
  check(
    result.status !== null && result.status !== 0,
    `the 600 MiB write unexpectedly exited ${result.status}: ${output.slice(0, 500)}`,
  );
  check(
    /No space left on device|Disk quota exceeded/i.test(output),
    `the persistent write failed without a clear ENOSPC: ${output.slice(0, 500)}`,
  );

  // The other two volumes must still accept and remove a small file after cleanup.
  const writable = dockerTry(
    "exec",
    container,
    "sh",
    "-c",
    `for d in /box/pi-agent /box/store; do f="$d/.agent-box-write-test-${nonce}"; printf ok > "$f" || exit 1; rm -f "$f" || exit 1; done`,
  );
  check(writable.status === 0, `another volume path is not writable: ${writable.stderr.slice(0, 300)}`);

  return {
    status: "ENFORCED",
    volumeRoot,
    ddStatus: result.status,
    evidence: "ENOSPC at the 512 MiB filesystem",
    fileRemoved: true,
    otherPathsWritable: true,
    output: output.slice(0, 300),
  };
}


async function main() {
  const volumeRoot = volumeRootFromEnv(process.env.AGENT_BOX_VOLUME_ROOT);
  const configured = requireLimit(volumeRoot);
  check(docker("inspect", "-f", "{{.State.Running}}", container).trim() === "true", "B stopped before the triggers");
  await waitContainerHealth("B", 8787);

  const cpu = await triggerCpu();
  const memory = triggerMemoryOom();
  const pids = triggerPids();
  const tmpfs = triggerTmpfs();
  const persistentDisk = volumeRoot === "" ? undefined : triggerPersistentDisk(volumeRoot);
  await waitContainerHealth("B after OOM", 8787, 60_000);
  const turn = await triggerTurnTimeout();
  check(docker("inspect", "-f", "{{.State.Running}}", container).trim() === "true", "B is not running after the limit proofs");

  console.log(
    JSON.stringify(
      {
        status: persistentDisk === undefined ? "PASS-WITH-OPEN-DISK-BLOCKER" : "PASS",
        container,
        configured,
        triggered: {
          cpu,
          memory,
          pids,
          tmpfs,
          ...(persistentDisk === undefined ? {} : { persistentDisk }),
          turn,
        },
        ...(persistentDisk === undefined
          ? {
              persistentVolumeDiskLimit: {
                status: "NOT ENFORCED",
                reason: "rootless overlay2 on ext3 offers no per-volume quota. The Phase-2 --storage-opt size=64m probe produced no visible/enforced cap (container saw 150G; an 80MiB write succeeded). Named volumes are plain directories and cannot be capped by that flag.",
                enforcedNow: "only the /tmp tmpfs (128 MiB) is a real disk cap",
              },
            }
          : {}),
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
