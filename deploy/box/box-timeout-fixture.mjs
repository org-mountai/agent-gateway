#!/usr/bin/env node
/**
 * Slow local upstream for the box turn-budget fixture.
 *
 * It listens only on the fixture's loopback and answers after a delay, so the
 * gateway's own requestTimeoutMs is what must stop the turn. It carries no
 * credential and returns a minimal OpenAI-compatible completion.
 */
import { createServer } from "node:http";

const delayMs = Number(process.env.STUB_DELAY_MS ?? "2000");

const server = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "fixture-completion",
          object: "chat.completion",
          created: 0,
          model: "stub",
          choices: [
            { index: 0, message: { role: "assistant", content: "late" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    }, delayMs);
  });
});

server.listen(18789, "127.0.0.1", () => {
  process.stderr.write(`stub ready after ${delayMs} ms\n`);
});
