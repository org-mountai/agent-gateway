/**
 * Deterministic runtime with no model and no side effects. It is the executable
 * specification of the protocol: it never executes a tool, it only reports what
 * it would like the client to execute.
 *
 * Script (last message decides, everything is a pure function of the input):
 *   role "user"  and text starts with `tool:<name>`  -> emit that client tool call
 *   role "tool"                                      -> accept the result, answer
 *   anything else                                    -> echo the last user text
 */
import type {
  AgentRuntime,
  ClientToolCall,
  ConversationReference,
  ConversationStart,
  RuntimeConversation,
  RuntimeEvent,
  RuntimeInput,
  Usage,
} from "../runtime.ts";

export interface FakeRuntimeOptions {
  /** Delay between emitted deltas; 0 keeps tests fast, larger values allow aborts. */
  chunkDelayMs?: number;
}

export interface FakeRuntimeObservations {
  /** Conversation ids the gateway asked the runtime to start, in order. */
  started: string[];
  /** Exactly what the gateway handed to `run`, in order. */
  runs: RuntimeInput[];
  /**
   * Tools the runtime was asked to execute on the server. Phase 1 requires this
   * to stay empty for client tools: the gateway must forward calls, not run them.
   */
  serverToolExecutions: string[];
  /** Abort signals the runtime observed. */
  aborts: number;
  /** Conversations disposed by the gateway. */
  disposed: string[];
}

export interface FakeRuntime extends AgentRuntime {
  readonly observations: FakeRuntimeObservations;
}

export function createFakeRuntime(options: FakeRuntimeOptions = {}): FakeRuntime {
  const chunkDelayMs = options.chunkDelayMs ?? 0;
  const observations: FakeRuntimeObservations = {
    started: [],
    runs: [],
    serverToolExecutions: [],
    aborts: 0,
    disposed: [],
  };
  const conversations = new Map<string, RuntimeConversation>();
  // Tool-call ids only need to be unique within a conversation, but a global
  // counter keeps them unambiguous across conversations in tests as well.
  let callSequence = 0;

  function conversationFor(reference: ConversationReference): RuntimeConversation {
    const existing = conversations.get(reference.conversationId);
    if (existing) return existing;
    const created: RuntimeConversation = {
      reference,
      run: (input, signal) => generate(input, signal),
      async dispose() {
        observations.disposed.push(reference.conversationId);
        conversations.delete(reference.conversationId);
      },
    };
    conversations.set(reference.conversationId, created);
    return created;
  }

  async function* generate(input: RuntimeInput, signal: AbortSignal): AsyncIterable<RuntimeEvent> {
    observations.runs.push(input);

    // A real runtime decides with latency; this pause is where cancellation lands.
    if (chunkDelayMs > 0) await delay(chunkDelayMs, signal);
    if (signal.aborted) {
      observations.aborts += 1;
      return;
    }

    // Stops a turn cleanly when the client went away between deltas.
    async function pace(): Promise<boolean> {
      if (chunkDelayMs > 0) await delay(chunkDelayMs, signal);
      if (!signal.aborted) return true;
      observations.aborts += 1;
      return false;
    }

    const script = scriptFor(input.messages, () => `call_${(++callSequence).toString(36)}_fake`);

    if (script.kind === "tool") {
      // Deferred to the tool round trip: report the call, execute nothing.
      yield { type: "tool.call", call: script.call };
      yield { type: "usage", usage: usageFor(input, "") };
      yield { type: "completed", finishReason: "tool_calls" };
      return;
    }

    for (const chunk of chunkText(script.reasoning)) {
      if (signal.aborted || !(await pace())) return;
      yield { type: "reasoning.delta", text: chunk };
    }
    for (const chunk of chunkText(script.text)) {
      if (signal.aborted || !(await pace())) return;
      yield { type: "text.delta", text: chunk };
    }
    yield { type: "usage", usage: usageFor(input, script.reasoning + script.text) };
    yield { type: "completed", finishReason: "stop" };
  }

  return {
    observations,
    async startConversation(input: ConversationStart) {
      observations.started.push(input.conversationId);
      return conversationFor({ conversationId: input.conversationId });
    },
    async resumeConversation(reference: ConversationReference) {
      return conversationFor(reference);
    },
  };
}

type Script =
  | { kind: "tool"; call: ClientToolCall }
  | { kind: "text"; reasoning: string; text: string };

function scriptFor(messages: RuntimeInput["messages"], nextCallId: () => string): Script {
  const last = messages.at(-1);
  if (!last) return { kind: "text", reasoning: "", text: "" };

  if (last.role === "user" && last.content.startsWith("tool:")) {
    const [name, ...rest] = last.content.slice("tool:".length).split(" ");
    const args = rest.join(" ").trim();
    return {
      kind: "tool",
      call: {
        id: nextCallId(),
        name: name ?? "unknown",
        arguments: args.length > 0 ? args : "{}",
      },
    };
  }

  if (last.role === "tool") {
    return { kind: "text", reasoning: "", text: `Tool result received: ${last.content}` };
  }

  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  if (lastUser && lastUser.role === "user") {
    if (lastUser.content.startsWith("think:")) {
      return { kind: "text", reasoning: "Denke nach.", text: lastUser.content.slice("think:".length) };
    }
    return { kind: "text", reasoning: "", text: lastUser.content };
  }
  return { kind: "text", reasoning: "", text: "" };
}

/** Splits by code point so a delta can never bisect a surrogate pair. */
function chunkText(text: string, size = 8): string[] {
  const codePoints = Array.from(text);
  const chunks: string[] = [];
  for (let index = 0; index < codePoints.length; index += size) {
    chunks.push(codePoints.slice(index, index + size).join(""));
  }
  return chunks;
}

function usageFor(input: RuntimeInput, reply: string): Usage {
  const prompt = Math.ceil(input.messages.reduce((sum, message) => sum + messageLength(message), 0) / 4);
  const completion = Math.ceil(Array.from(reply).length / 4);
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function messageLength(message: RuntimeInput["messages"][number]): number {
  if (message.role === "assistant") {
    return (
      Array.from(message.content).length +
      message.toolCalls.reduce((sum, call) => sum + Array.from(call.name).length + Array.from(call.arguments).length, 0)
    );
  }
  return Array.from(message.content).length;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    function finish(): void {
      clearTimeout(timer);
      resolve();
    }
  });
}
