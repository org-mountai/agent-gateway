import { conflict } from "./errors.ts";
import type { AgentRuntime, ClientToolCall, RuntimeConversation } from "./runtime.ts";

/**
 * Unambiguous conversation key. Each part is percent-encoded so a client id can
 * never impersonate a different principal or model.
 */
export function conversationKey(principalId: string, modelId: string, clientConversationId: string): string {
  return [principalId, modelId, clientConversationId].map(encodeURIComponent).join(":");
}

/** One runtime conversation plus the client work it is currently waiting for. */
export interface ConversationEntry {
  conversation: RuntimeConversation;
  /** Tool calls handed to the client and not yet answered. */
  pendingToolCalls: ClientToolCall[];
}

/** Held for the duration of one turn; releasing it admits the next turn. */
export interface TurnLease {
  release(): void;
}

/**
 * In-memory conversation registry with one in-flight turn per conversation.
 *
 * Two concurrent prompts for one conversation are rejected instead of queued:
 * the second request was built from a transcript that does not include the first
 * turn's result, so running it later would silently mix two branches. Different
 * principals or models share no key and therefore never block each other.
 *
 * Phase 1 has no durable state on purpose: a restart loses conversations and
 * clients must then start a new branch.
 */
export class ConversationStore {
  readonly #runtime: AgentRuntime;
  readonly #entries = new Map<string, ConversationEntry>();
  readonly #opening = new Map<string, Promise<ConversationEntry>>();
  readonly #busy = new Set<string>();

  constructor(runtime: AgentRuntime) {
    this.#runtime = runtime;
  }

  /**
   * Admits a turn and returns the lease that must be released when it ends.
   * The conversation is claimed synchronously, so two requests racing on a new
   * conversation cannot both start one.
   */
  async beginTurn(key: string, model: string): Promise<{ entry: ConversationEntry; lease: TurnLease }> {
    if (this.#busy.has(key)) {
      throw conflict("This conversation already has a turn in progress.", "conversation_busy");
    }
    this.#busy.add(key);

    try {
      const entry = await this.#open(key, model);
      return {
        entry,
        lease: {
          release: () => {
            this.#busy.delete(key);
          },
        },
      };
    } catch (error) {
      this.#busy.delete(key);
      throw error;
    }
  }

  #open(key: string, model: string): Promise<ConversationEntry> {
    const existing = this.#entries.get(key);
    if (existing) return Promise.resolve(existing);

    const inProgress = this.#opening.get(key);
    if (inProgress) return inProgress;

    const started = this.#runtime.startConversation({ conversationId: key, model }).then((conversation) => {
      const entry: ConversationEntry = { conversation, pendingToolCalls: [] };
      this.#entries.set(key, entry);
      this.#opening.delete(key);
      return entry;
    });
    started.catch(() => this.#opening.delete(key));
    this.#opening.set(key, started);
    return started;
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    this.#opening.clear();
    this.#busy.clear();
    await Promise.all(entries.map((entry) => entry.conversation.dispose()));
  }
}
