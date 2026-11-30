/**
 * Where a gateway conversation keeps its native Pi session and its routing
 * metadata.
 *
 * Shared by the explicit Pi adapter (`pi.ts`) and the native-session adapter
 * (`pi-native.ts`). Both need the same three facts about a conversation: which
 * native session file belongs to it, which scope it was opened for, and which
 * client-owned tool calls are still open. None of that is transcript content, and
 * none of it lives in the deployment's working directory: sessions and metadata
 * belong in the store the deployment configured.
 *
 * The shape is persisted as JSON next to the session files, so it stays readable
 * by a process that restarts. Version 2 adds the scope a conversation belongs
 * to, which is what makes a stored pending call attributable after a restart.
 * Version 1 stays readable for conversations opened by explicit id; it is simply
 * invisible to restart recovery, because it cannot prove whose call it is.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ConversationScope } from "../runtime.ts";

export const SIDECAR_VERSION = 2;
export const LEGACY_SIDECAR_VERSION = 1;

/** A call handed to the client and not yet answered, as persisted on disk. */
export interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
  /** Session entry of the assistant turn that asked for it. */
  assistantEntryId: string;
}

/**
 * Routing metadata next to the native session: which file belongs to this
 * conversation and which calls are open. It never stores transcript content.
 */
export interface ConversationSidecar {
  version: typeof SIDECAR_VERSION | typeof LEGACY_SIDECAR_VERSION;
  /** Absent for version 1 and for a runtime driven without a gateway scope. */
  scope?: ConversationScope;
  sessionFile?: string;
  pendingToolCalls: PendingToolCall[];
}

export interface ConversationState {
  readonly sidecarPath: string;
  readonly sessionDir: string;
  /** Per-conversation scratch directory of the explicit adapter; the native adapter ignores it. */
  readonly workspaceDir: string;
  sidecar: ConversationSidecar;
  /** Only a conversation started by the gateway knows its scope. */
  scope?: ConversationScope;
  manager?: SessionManager;
}

export function conversationPaths(storeDir: string, conversationId: string) {
  const digest = createHash("sha256").update(conversationId).digest("hex");
  const root = join(storeDir, "conversations", digest);
  return {
    sidecarPath: join(root, "conversation.json"),
    sessionDir: join(root, "sessions"),
    workspaceDir: join(root, "workspace"),
  };
}

export function readScope(value: unknown): ConversationScope | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { principalId, modelId, clientConversationId } = record;
  if (typeof principalId !== "string" || principalId.length === 0) return undefined;
  if (typeof modelId !== "string" || modelId.length === 0) return undefined;
  if (typeof clientConversationId !== "string" || clientConversationId.length === 0) return undefined;
  return { principalId, modelId, clientConversationId };
}

export function readSidecar(path: string): ConversationSidecar | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const record = parsed as Record<string, unknown>;
    const version = record["version"];
    if (version !== SIDECAR_VERSION && version !== LEGACY_SIDECAR_VERSION) return undefined;
    const pending = Array.isArray(record["pendingToolCalls"]) ? record["pendingToolCalls"] : [];
    const sessionFile = typeof record["sessionFile"] === "string" ? record["sessionFile"] : undefined;
    // A missing or malformed scope is not corruption: the file stays usable by an
    // explicit conversation id, it only cannot be attributed during recovery.
    const scope = readScope(record["scope"]);
    return {
      version,
      ...(scope === undefined ? {} : { scope }),
      ...(sessionFile === undefined ? {} : { sessionFile }),
      pendingToolCalls: pending.flatMap((entry): PendingToolCall[] => {
        if (typeof entry !== "object" || entry === null) return [];
        const call = entry as Record<string, unknown>;
        const { id, name, arguments: args, assistantEntryId } = call;
        if (typeof id !== "string" || typeof name !== "string" || typeof assistantEntryId !== "string") return [];
        return [{ id, name, arguments: typeof args === "string" ? args : "{}", assistantEntryId }];
      }),
    };
  } catch {
    return undefined;
  }
}

export function loadConversationState(
  storeDir: string,
  conversationId: string,
  scope?: ConversationScope,
): ConversationState {
  const paths = conversationPaths(storeDir, conversationId);
  const sidecar: ConversationSidecar = readSidecar(paths.sidecarPath) ?? {
    version: SIDECAR_VERSION,
    pendingToolCalls: [],
  };
  // A re-opened conversation keeps the scope it was stored with; a fresh one gets
  // the scope the core handed in. Two identifiers and the client id are recorded,
  // never transcript content.
  const effective = scope ?? sidecar.scope;
  return { ...paths, sidecar, ...(effective === undefined ? {} : { scope: effective }) };
}

/** Atomic enough: write a temporary file, then rename it over the sidecar. */
export function persistSidecar(state: ConversationState): void {
  const file = state.manager?.getSessionFile();
  if (file !== undefined) state.sidecar.sessionFile = file;
  state.sidecar.version = SIDECAR_VERSION;
  if (state.scope !== undefined) state.sidecar.scope = state.scope;
  mkdirSync(dirname(state.sidecarPath), { recursive: true });
  const temporary = `${state.sidecarPath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state.sidecar, null, 2)}\n`);
  renameSync(temporary, state.sidecarPath);
}

export function hasNativeSession(state: ConversationState): boolean {
  if (state.manager !== undefined) return true;
  const file = state.sidecar.sessionFile;
  return file !== undefined && existsSync(file);
}

/** Forget this conversation's native state; the file stays on disk, unreferenced. */
export function resetConversation(state: ConversationState): void {
  state.manager = undefined;
  state.sidecar = { version: SIDECAR_VERSION, pendingToolCalls: [] };
}

/** The assistant entry on the active branch that asked for exactly these calls. */
export function findAssistantEntry(manager: SessionManager, ids: string[]): string | undefined {
  const branch = manager.getBranch();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
    const found = ids.every((id) =>
      entry.message.role === "assistant" &&
      entry.message.content.some((block) => block.type === "toolCall" && block.id === id),
    );
    if (found) return entry.id;
  }
  return undefined;
}

/** Whether the branch already ends in the results for these calls (a crash after the write). */
export function branchAlreadyAnswered(manager: SessionManager, pending: PendingToolCall[]): boolean {
  const branch = manager.getBranch().filter((entry) => entry.type === "message");
  if (branch.length < pending.length) return false;
  const tail = branch.slice(-pending.length);
  return tail.every((entry, index) => {
    if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
    const message = entry.message;
    return message.toolCallId === pending[index]?.id && message.isError === false;
  });
}

/**
 * Conversations of one scope that still wait for exactly these client calls.
 *
 * The store already holds everything this needs: each conversation's sidecar
 * names its scope and its open calls, so no second index and no new store is
 * introduced. Two rules keep it safe:
 *
 * - the scope is compared before any call id is looked at, so a stored
 *   conversation of another principal or another logical model is never even a
 *   candidate for a match;
 * - the open call set must be identical, not overlapping, and a conversation
 *   whose native session file is gone is skipped, because resuming it would
 *   rebuild a history that no longer exists.
 *
 * Only conversation ids are returned. Deciding what zero or several matches
 * mean stays in the core, which is also where the error codes live.
 */
export function findPendingConversations(
  storeDir: string,
  scope: { principalId: string; modelId: string },
  toolCallIds: readonly string[],
): string[] {
  if (toolCallIds.length === 0) return [];
  const wanted = [...toolCallIds].sort();
  const root = join(storeDir, "conversations");

  let entries: string[];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }

  const matches: string[] = [];
  for (const name of entries) {
    const sidecar = readSidecar(join(root, name, "conversation.json"));
    if (sidecar?.scope === undefined) continue;
    if (sidecar.scope.principalId !== scope.principalId) continue;
    if (sidecar.scope.modelId !== scope.modelId) continue;
    if (sidecar.sessionFile === undefined || !existsSync(sidecar.sessionFile)) continue;

    const pending = sidecar.pendingToolCalls.map((call) => call.id).sort();
    if (pending.length !== wanted.length) continue;
    if (pending.some((id, index) => id !== wanted[index])) continue;
    matches.push(sidecar.scope.clientConversationId);
  }
  return matches;
}
