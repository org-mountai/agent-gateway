/**
 * Buffers Pi's callback events so a runtime turn can stay an async iterable.
 *
 * Pi delivers run progress through callbacks; the gateway contract is one
 * `AsyncIterable<RuntimeEvent>`. This queue is the seam between the two, shared
 * by the explicit and the native-session adapters.
 */
import type { RuntimeEvent } from "../runtime.ts";

export class EventQueue {
  private readonly items: RuntimeEvent[] = [];
  private waiting?: () => void;
  private closed = false;
  private failure?: unknown;

  push(event: RuntimeEvent): void {
    if (this.closed) return;
    this.items.push(event);
    this.waiting?.();
    this.waiting = undefined;
  }

  fail(error: unknown): void {
    this.failure = error;
  }

  close(): void {
    this.closed = true;
    this.waiting?.();
    this.waiting = undefined;
  }

  async *drain(): AsyncGenerator<RuntimeEvent> {
    for (;;) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) {
        if (this.failure !== undefined) throw this.failure;
        return;
      }
      await new Promise<void>((resolve) => {
        this.waiting = resolve;
      });
    }
  }
}
