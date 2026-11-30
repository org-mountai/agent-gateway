import { conflict } from "./errors.ts";
import type { AgentRuntime, ClientToolCall, ConversationScope, RuntimeConversation } from "./runtime.ts";

/**
 * Unambiguous conversation key. Each part is percent-encoded so a client id can
 * never impersonate a different principal or model.
 */
export function conversationKey(principalId: string, modelId: string, clientConversationId: string): string {
  return [principalId, modelId, clientConversationId].map(encodeURIComponent).join(":");
}

export type { ConversationScope } from "./runtime.ts";

/** One runtime conversation plus the client work it is currently waiting for. */
export interface ConversationEntry {
  /** The scope this entry belongs to; the source of every lookup boundary. */
  readonly scope: ConversationScope;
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
  async beginTurn(scope: ConversationScope): Promise<{ entry: ConversationEntry; lease: TurnLease }> {
    const key = conversationKey(scope.principalId, scope.modelId, scope.clientConversationId);
    if (this.#busy.has(key)) {
      throw conflict("This conversation already has a turn in progress.", "conversation_busy");
    }
    this.#busy.add(key);

    try {
      const entry = await this.#open(key, scope);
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

  #open(key: string, scope: ConversationScope): Promise<ConversationEntry> {
    const existing = this.#entries.get(key);
    if (existing) return Promise.resolve(existing);

    const inProgress = this.#opening.get(key);
    if (inProgress) return inProgress;

    const started = this.#runtime
      .startConversation({ conversationId: key, model: scope.modelId, scope })
      .then((conversation) => {
        const entry: ConversationEntry = { scope, conversation, pendingToolCalls: [] };
        this.#entries.set(key, entry);
        this.#opening.delete(key);
        return entry;
      });
    started.catch(() => this.#opening.delete(key));
    this.#opening.set(key, started);
    return started;
  }

  /**
   * Every in-memory conversation of one principal and logical model that is
   * waiting for exactly these client tool calls.
   *
   * Lookup only — the caller decides what zero or several matches mean. The
   * boundary is not a parameter the caller can widen: an entry from another
   * principal or another logical model is never inspected, and a conversation is
   * only a match when its unanswered call set is identical, not merely related.
   *
   * This is why a client-supplied tool-call id is not a credential: authentication
   * already happened, and the id can only ever address a conversation inside the
   * authenticated principal's own namespace.
   */
  waitingFor(
    scope: { principalId: string; modelId: string },
    toolCallIds: readonly string[],
  ): ConversationEntry[] {
    if (toolCallIds.length === 0) return [];
    const wanted = [...toolCallIds].sort();
    const matches: ConversationEntry[] = [];

    for (const entry of this.#entries.values()) {
      if (entry.scope.principalId !== scope.principalId) continue;
      if (entry.scope.modelId !== scope.modelId) continue;

      const pending = entry.pendingToolCalls.map((call) => call.id).sort();
      if (pending.length !== wanted.length) continue;
      if (pending.some((id, index) => id !== wanted[index])) continue;
      matches.push(entry);
    }
    return matches;
  }

  /**
   * The client conversation ids of one scope that wait for exactly these calls,
   * in memory **and** in whatever the runtime persisted.
   *
   * Both sources are consulted every time: a conversation that survived a
   * restart is not in memory, and a second one could be, so a memory-only answer
   * could hide a real ambiguity. Matches are deduplicated by conversation id, so
   * the same conversation found twice still counts once. The caller keeps the
   * decision — zero, one or several — and therefore the error codes.
   */
  async resolveWaiting(
    scope: { principalId: string; modelId: string },
    toolCallIds: readonly string[],
  ): Promise<string[]> {
    if (toolCallIds.length === 0) return [];

    const found = new Set(
      this.waitingFor(scope, toolCallIds).map((entry) => entry.scope.clientConversationId),
    );

    if (this.#runtime.pendingConversations !== undefined) {
      for (const conversationId of await this.#runtime.pendingConversations(scope, toolCallIds)) {
        found.add(conversationId);
      }
    }

    return [...found];
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.#entries.values()];
    this.#entries.clear();
    this.#opening.clear();
    this.#busy.clear();
    await Promise.all(entries.map((entry) => entry.conversation.dispose()));
  }
}
