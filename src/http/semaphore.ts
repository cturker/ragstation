import { OperationTimeoutError } from "../observability/timeout.js";

/**
 * Thrown when a request waited longer than its queue timeout for a free slot (queueTimeoutMs (Settings > Load)). It is a
 * timeout, so older callers that only check for timeouts keep working; callers that know it answer
 * 503 MODEL_BACKPRESSURE with Retry-After and how long the request waited.
 */
export class QueueTimeoutError extends OperationTimeoutError {
  constructor(readonly waitedMs: number, readonly timeoutMs: number) {
    super(`Waited ${waitedMs}ms for a free slot (queue timeout ${timeoutMs}ms).`);
    this.name = "QueueTimeoutError";
  }
}

export type SemaphoreAcquireOptions = {
  abortSignal?: AbortSignal;
  /** Called once, synchronously, when the caller has to wait (every slot is taken). */
  onQueued?: () => void;
  /**
   * Waiting callers with different keys take turns (round-robin), callers with the same key go in arrival order.
   * The RAG paths use the tenant id, so one tenant's burst cannot make another tenant wait behind all of it.
   */
  fairnessKey?: string;
};

export class Semaphore {
  private count = 0;
  /** Waiting callers per fairness key; the map's order is the round-robin order. */
  private readonly queues = new Map<string, Array<() => void>>();
  private waitingCount = 0;

  constructor(private maxSlots: number) {}

  /** Slots available. */
  get limit(): number {
    return this.maxSlots;
  }

  /**
   * Changes the number of slots (a service's maxParallelRequests was edited). More slots go to waiting callers at
   * once; with fewer, callers already holding a slot finish and no new one starts until the count is below the limit.
   */
  setLimit(value: number): void {
    this.maxSlots = Math.max(1, value);
    while (this.count < this.maxSlots) {
      const next = this.takeNext();
      if (!next) break;
      this.count++;
      next();
    }
  }

  /** Slots in use right now. */
  get inUse(): number {
    return this.count;
  }

  /** Callers waiting for a slot right now. */
  get waiting(): number {
    return this.waitingCount;
  }

  /**
   * Waits for a slot. `timeoutMs` bounds only the wait: it rejects with a QueueTimeoutError. The work done
   * with the slot has its own timeout.
   */
  async acquire(timeoutMs: number, options: SemaphoreAcquireOptions = {}): Promise<void> {
    const abortSignal = options.abortSignal;

    if (abortSignal?.aborted) {
      throw abortError("Request aborted while waiting for semaphore");
    }
    if (this.count < this.maxSlots) {
      this.count++;
      return;
    }

    const queuedAt = Date.now();
    const key = options.fairnessKey ?? "";
    return new Promise((resolve, reject) => {
      let isDone = false;

      const cleanup = () => {
        isDone = true;
        clearTimeout(timeoutTimer);
        abortSignal?.removeEventListener("abort", onAbort);
      };

      const remove = () => {
        const queue = this.queues.get(key);
        const index = queue ? queue.indexOf(execute) : -1;
        if (!queue || index === -1) return;
        queue.splice(index, 1);
        this.waitingCount -= 1;
        if (queue.length === 0) this.queues.delete(key);
      };

      // Called by release(), which hands its slot over: the count stays the same.
      const execute = () => {
        if (isDone) return;
        cleanup();
        resolve();
      };

      const onAbort = () => {
        if (isDone) return;
        cleanup();
        remove();
        reject(abortError("Request aborted while waiting for semaphore"));
      };

      const onTimeout = () => {
        if (isDone) return;
        cleanup();
        remove();
        // A typed timeout so callers map it to 503 MODEL_BACKPRESSURE instead of a 500.
        reject(new QueueTimeoutError(Date.now() - queuedAt, timeoutMs));
      };

      const timeoutTimer = setTimeout(onTimeout, timeoutMs);
      abortSignal?.addEventListener("abort", onAbort);
      const queue = this.queues.get(key);
      if (queue) queue.push(execute);
      else this.queues.set(key, [execute]);
      this.waitingCount += 1;
      options.onQueued?.();
    });
  }

  release(): void {
    // Over the limit (it was lowered): this slot is gone, nobody gets it.
    if (this.count > this.maxSlots) {
      this.count--;
      return;
    }
    const next = this.takeNext();
    if (next) next(); // the slot goes straight to the next caller
    else this.count--;
  }

  /** The first key's oldest caller; that key then goes to the back of the round-robin. */
  private takeNext(): (() => void) | undefined {
    const first = this.queues.entries().next();
    if (first.done) return undefined;
    const [key, queue] = first.value;
    const next = queue.shift();
    this.queues.delete(key);
    if (queue.length > 0) this.queues.set(key, queue);
    this.waitingCount -= 1;
    return next;
  }

  /**
   * Runs a task with a slot. `queueTimeoutMs` bounds the wait for the slot only; give the task its own timeout.
   */
  async run<T>(
    task: () => Promise<T>,
    queueTimeoutMs: number,
    options: SemaphoreAcquireOptions = {},
  ): Promise<T> {
    await this.acquire(queueTimeoutMs, options);
    const abortSignal = options.abortSignal;
    try {
      if (abortSignal?.aborted) {
        throw abortError("Request aborted before running task");
      }
      return await task();
    } finally {
      this.release();
    }
  }
}

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}
