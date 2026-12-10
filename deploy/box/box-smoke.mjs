#!/usr/bin/env node
/**
 * Phase-1 smoke proof for one rootless Agent Box.
 *
 * It drives only the public HTTP contract, then uses the Docker CLI for the two
 * restart cases and for reading the synthetic workspace. It never prints the
 * gateway token or any provider credential. The token comes from the box's
 * runtime state file, never from this script.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const name = process.env.AGENT_BOX_NAME ?? "a";
const stateRoot = process.env.AGENT_BOX_STATE ?? join(homedir(), ".local", "state", "agent-box", name);
const dockerHost = process.env.DOCKER_HOST ?? `unix://${join(stateRoot, "run", "docker.sock")}`;
const container = process.env.AGENT_BOX_CONTAINER ?? `agent-box-${name}`;
const port = process.env.AGENT_BOX_PORT ?? "18787";
const baseUrl = process.env.AGENT_BOX_URL ?? `http://127.0.0.1:${port}`;
const tokenFile = process.env.AGENT_BOX_TOKEN_FILE ?? join(stateRoot, "gateway-token");
const model = process.env.AGENT_BOX_MODEL ?? "assistant";
const token = readFileSync(tokenFile, "utf8").trim();

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function docker(...args) {
  try {
    return execFileSync("docker", args, {
      env: { ...process.env, DOCKER_HOST: dockerHost },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error.stderr === undefined ? "" : String(error.stderr).trim();
    throw new Error(`docker ${args.join(" ")} failed${stderr === "" ? "" : `: ${stderr}`}`);
  }
}

function inContainer(script) {
  return docker("exec", container, "sh", "-c", script);
}

// Independent nonce proof: the conversation nonce must never reach any file in
// the synthetic workspace, not just PROOF.txt or MEMORY.md.
function workspaceMatches(text) {
  return inContainer(`grep -RIlF '${text}' /box/workspace 2>/dev/null || true`).trim();
}

function assertConversationNonceAbsent(nonce, stage) {
  const hits = workspaceMatches(nonce);
  check(hits === "", `${stage}: conversation nonce found in workspace files: ${hits}`);
}

// The gateway's node process, not a healthcheck `node -e` and not the shell
// running this probe. Node 24's `/proc/<pid>/comm` is "MainThread", so identify
// it by the anchored argv instead. The probe shell's own argv starts with
// /bin/sh and cannot match `^node src/main.ts`.
const GATEWAY_PIDS = `for p in /proc/[0-9]*; do
  if tr '\\000' ' ' < "$p/cmdline" 2>/dev/null | grep -q '^node src/main.ts'; then
    basename "$p"
  fi
done`;

const KILL_GATEWAY = `for p in /proc/[0-9]*; do
  if tr '\\000' ' ' < "$p/cmdline" 2>/dev/null | grep -q '^node src/main.ts'; then
    kill -TERM "$(basename "$p")"
  fi
done`;

function gatewayPids() {
  return inContainer(GATEWAY_PIDS)
    .split(/\s+/)
    .filter((value) => value.length > 0)
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0);
}

async function waitForNodeRestart(oldPid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = "no observation";
  while (Date.now() < deadline) {
    try {
      const pids = gatewayPids();
      last = pids.length === 0 ? "no gateway node process" : `gateway pids=${pids.join(",")}`;
      if (!pids.includes(oldPid) && pids.length > 0) return pids;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  throw new Error(`gateway node process did not restart within ${timeoutMs}ms (${last})`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitHealth(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const body = await response.json();
        check(body.status === "ok", "healthz returned a non-ok status");
        return body;
      }
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(250);
  }
  throw new Error(`healthz did not become ready within ${timeoutMs}ms (${last})`);
}

async function jsonRequest(path, { method = "GET", body, headers = {}, timeoutMs = 180_000 } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { response, text, json };
}

async function chat(conversationId, prompt, { stream = false, timeoutMs = 180_000 } = {}) {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-agent-conversation-id": conversationId,
    },
    body: JSON.stringify({
      model,
      stream,
      messages: [{ role: "user", content: prompt }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { response, text };
}

function completionText(body) {
  const content = body?.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : "";
}

async function postSse(conversationId, prompt) {
  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "text/event-stream",
      "x-agent-conversation-id": conversationId,
    },
    body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: prompt }] }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`SSE request failed with HTTP ${response.status}: ${errorText.slice(0, 1000)}`);
  }
  check(
    (response.headers.get("content-type") ?? "").includes("text/event-stream"),
    `SSE response has content-type ${response.headers.get("content-type")}`,
  );
  check(response.body !== null, "SSE response has no body");

  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let done = false;

  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const event = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      for (const line of event.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice("data:".length).trim();
        if (data === "[DONE]") {
          done = true;
          continue;
        }
        try {
          const parsed = JSON.parse(data);
          const delta = parsed?.choices?.[0]?.delta?.content;
          if (typeof delta === "string") content += delta;
        } catch {
          // Non-JSON SSE data is not part of this contract.
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }

  check(done, "SSE stream did not end with [DONE]");
  return { content, done };
}

async function main() {
  console.log(`box=${container} url=${baseUrl} docker=${dockerHost}`);

  const health = await waitHealth();
  console.log(`healthz: status=${health.status} version=${health.version}`);

  const models = await jsonRequest("/v1/models");
  check(models.response.status === 200, `models returned HTTP ${models.response.status}`);
  const ids = (models.json?.data ?? []).map((entry) => entry.id);
  check(ids.includes(model), `models did not include ${model}: ${JSON.stringify(ids)}`);
  console.log(`models: ${ids.join(",")}`);

  const conversationNonce = `box-conv-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const workspaceNonce = `box-ws-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const conversationId = `smoke-${conversationNonce}`;
  const prompt = [
    `This is a synthetic Phase-1 proof.`,
    `Conversation nonce: ${conversationNonce}`,
    `Workspace nonce: ${workspaceNonce}`,
    `Use the bash tool to run exactly: printf '%s\\n' '${workspaceNonce}' > /box/workspace/PROOF.txt`,
    `Then use the bash tool to run exactly: printf '%s\\n' '- box-proof ${workspaceNonce}' >> /box/workspace/MEMORY.md`,
    `Do NOT write the conversation nonce to any file.`,
    `Then reply with exactly: BOX-PROOF ${conversationNonce} ${workspaceNonce}`,
    `Do not skip the two tool calls.`,
  ].join("\n");

  const first = await chat(conversationId, prompt);
  check(first.response.status === 200, `JSON turn returned HTTP ${first.response.status}: ${first.text.slice(0, 1000)}`);
  const firstBody = JSON.parse(first.text);
  const firstText = completionText(firstBody);
  check(firstText.includes(conversationNonce), `JSON turn did not return the conversation nonce: ${firstText.slice(0, 500)}`);
  check(firstText.includes(workspaceNonce), `JSON turn did not return the workspace nonce: ${firstText.slice(0, 500)}`);
  check(
    first.response.headers.get("x-agent-conversation-id") === conversationId,
    "gateway did not echo the conversation id",
  );
  console.log(`json turn: status=200 conversationNonce=${conversationNonce} workspaceNonce=${workspaceNonce}`);

  const proof = inContainer("cat /box/workspace/PROOF.txt").trim();
  check(proof.includes(workspaceNonce), `PROOF.txt does not contain the workspace nonce: ${proof}`);
  check(!proof.includes(conversationNonce), "PROOF.txt must not contain the conversation nonce");
  const memory = inContainer("cat /box/workspace/MEMORY.md");
  check(memory.includes(workspaceNonce), "MEMORY.md does not contain the workspace nonce");
  check(!memory.includes(conversationNonce), "MEMORY.md must not contain the conversation nonce");
  assertConversationNonceAbsent(conversationNonce, "initial turn");
  console.log("tool action + memory: workspace nonce only; conversation nonce absent in all workspace files");

  const sseConversation = `smoke-sse-${workspaceNonce}`;
  const sse = await postSse(sseConversation, "Reply with exactly SSE-OK and nothing else.");
  check(sse.content.toUpperCase().includes("SSE-OK"), `SSE content did not contain SSE-OK: ${sse.content.slice(0, 500)}`);
  console.log("sse turn: status=200 [DONE] content=SSE-OK");

  const startedBefore = docker("inspect", "-f", "{{.State.StartedAt}}", container).trim();
  const configBefore = inContainer("sha256sum /box/pi-agent/settings.json").trim();
  const pidsBefore = gatewayPids();
  check(pidsBefore.length === 1, `expected one gateway node process before restart, got ${pidsBefore.join(",")}`);
  const nodePidBefore = pidsBefore[0];
  inContainer(KILL_GATEWAY);
  const pidsAfter = await waitForNodeRestart(nodePidBefore, 30_000);
  await waitHealth(90_000);
  const nodePidAfter = pidsAfter[0];
  check(nodePidAfter !== nodePidBefore, "the gateway node PID did not change across the process restart");
  const startedAfterProcess = docker("inspect", "-f", "{{.State.StartedAt}}", container).trim();
  check(startedBefore === startedAfterProcess, "container restarted during the process-only restart");
  const configAfterProcess = inContainer("sha256sum /box/pi-agent/settings.json").trim();
  check(configBefore === configAfterProcess, "Pi settings changed across the process restart");
  console.log(`process restart: pid ${nodePidBefore} -> ${nodePidAfter}, container untouched, Pi settings unchanged`);

  const afterProcess = await chat(
    conversationId,
    "Without using any tools, repeat the conversation nonce from the very first message of this conversation. Reply with the conversation nonce only.",
  );
  check(afterProcess.response.status === 200, `process-restart turn returned HTTP ${afterProcess.response.status}`);
  const afterProcessText = completionText(JSON.parse(afterProcess.text));
  check(
    afterProcessText.includes(conversationNonce),
    `process-restart turn lost the conversation nonce: ${afterProcessText.slice(0, 500)}`,
  );
  console.log("process restart: native conversation continued");

  const proofAfterProcess = inContainer("cat /box/workspace/PROOF.txt").trim();
  check(proofAfterProcess.includes(workspaceNonce), "PROOF.txt lost the workspace nonce after the process restart");
  check(!proofAfterProcess.includes(conversationNonce), "PROOF.txt must not contain the conversation nonce after the process restart");
  const memoryAfterProcess = inContainer("cat /box/workspace/MEMORY.md");
  check(memoryAfterProcess.includes(workspaceNonce), "MEMORY.md lost the workspace nonce after the process restart");
  check(!memoryAfterProcess.includes(conversationNonce), "MEMORY.md must not contain the conversation nonce after the process restart");
  assertConversationNonceAbsent(conversationNonce, "process restart");
  console.log("process restart: workspace nonce intact, conversation nonce absent in all workspace files");

  docker("restart", container);
  await waitHealth(120_000);
  const startedAfterContainer = docker("inspect", "-f", "{{.State.StartedAt}}", container).trim();
  check(startedAfterContainer !== startedBefore, "container restart was not observed in StartedAt");
  const configAfterContainer = inContainer("sha256sum /box/pi-agent/settings.json").trim();
  check(configBefore === configAfterContainer, "Pi settings changed across the container restart");
  console.log("container restart: container restarted, Pi settings unchanged");

  // First prove the persisted conversation, without any tool that could read the
  // workspace file. Only then inspect the workspace and memory separately.
  const afterContainerTranscript = await chat(
    conversationId,
    "Without using any tools, repeat the conversation nonce from the very first message of this conversation. Reply with the conversation nonce only.",
  );
  check(
    afterContainerTranscript.response.status === 200,
    `container-restart transcript turn returned HTTP ${afterContainerTranscript.response.status}`,
  );
  const afterContainerTranscriptText = completionText(JSON.parse(afterContainerTranscript.text));
  check(
    afterContainerTranscriptText.includes(conversationNonce),
    `container-restart transcript turn lost the conversation nonce: ${afterContainerTranscriptText.slice(0, 500)}`,
  );
  console.log("container restart: native conversation continued without tools");

  const proofAfter = inContainer("cat /box/workspace/PROOF.txt").trim();
  check(proofAfter.includes(workspaceNonce), "PROOF.txt did not survive the container restart");
  check(!proofAfter.includes(conversationNonce), "PROOF.txt must not contain the conversation nonce after the container restart");
  const memoryAfter = inContainer("cat /box/workspace/MEMORY.md");
  check(memoryAfter.includes(workspaceNonce), "MEMORY.md did not survive the container restart");
  check(!memoryAfter.includes(conversationNonce), "MEMORY.md must not contain the conversation nonce after the container restart");
  assertConversationNonceAbsent(conversationNonce, "container restart");
  console.log("container restart: workspace nonce survived; conversation nonce absent in all workspace files");

  console.log(
    JSON.stringify(
      {
        status: "PASS",
        container,
        conversationNonce,
        workspaceNonce,
        conversationId,
        processRestart: { pidBefore: nodePidBefore, pidAfter: nodePidAfter },
        containerRestart: { startedAtBefore: startedBefore, startedAtAfter: startedAfterContainer },
        checks: [
          "healthz",
          "models",
          "json",
          "sse",
          "native-tool-action",
          "memory",
          "process-restart-pid",
          "container-restart-transcript",
          "workspace-memory-separate",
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
