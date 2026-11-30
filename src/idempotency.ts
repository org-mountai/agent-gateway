import { createHash } from "node:crypto";

/** A response captured well enough to be replayed byte-for-byte. */
export interface RecordedResponse {
  status: number;
  headers: Record<string, string>;
  /** Non-streaming JSON body. */
  body?: string;
  /** Streamed SSE frames, in order, exactly as they were written. */
  frames?: string[];
}

export type IdempotencyOutcome =
  | { kind: "fresh" }
  | { kind: "replay"; response: RecordedResponse }
  | { kind: "conflict" }
  | { kind: "in_progress" };

interface Entry {
  fingerprint: string;
  state: "in_progress" | "completed";
  response?: RecordedResponse;
}

/**
 * Remembers what a logical request produced, keyed by the authenticated
 * principal plus the client's `Idempotency-Key`.
 *
 * A key is never reused for a different body, and a replay never re-runs the
 * runtime: exactly-once external effects still require operation ids in the
 * tools themselves, because HTTP cannot promise them.
 */
export class IdempotencyStore {
  readonly #entries = new Map<string, Entry>();

  begin(scope: string, fingerprint: string): IdempotencyOutcome {
    const existing = this.#entries.get(scope);
    if (!existing) {
      this.#entries.set(scope, { fingerprint, state: "in_progress" });
      return { kind: "fresh" };
    }
    if (existing.fingerprint !== fingerprint) return { kind: "conflict" };
    if (existing.state === "in_progress") return { kind: "in_progress" };
    return { kind: "replay", response: existing.response as RecordedResponse };
  }

  complete(scope: string, response: RecordedResponse): void {
    const existing = this.#entries.get(scope);
    if (!existing) return;
    existing.state = "completed";
    existing.response = response;
  }

  /** Releases a key whose turn failed, so a retry is not blocked by a corpse. */
  forget(scope: string): void {
    this.#entries.delete(scope);
  }
}

/** Stable hash of a request body: key order must not create false conflicts. */
export function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
