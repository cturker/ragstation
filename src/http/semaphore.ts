import { OperationTimeoutError } from "../observability/timeout.js";

/**
 * Thrown when a request waited longer than its queue timeout for a free slot (limits.queueTimeoutMs). It is a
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
};

export class Semaphore {
  private count = 0;
  private queue: Array<() => void> = [];

  constructor(readonly limit: number) {}

  /** Slots in use right now. */
  get inUse(): number {
    return this.count;
  }

  /** Callers waiting for a slot right now. */
  get waiting(): number {
    return this.queue.length;
  }

  /**
   * Waits for a slot. `timeoutMs` bounds only the wait: it rejects with a QueueTimeoutError. The work done
   * with the slot has its own timeout.
   */
  async acquire(timeoutMs: number, abortSignalOrOptions?: AbortSignal | SemaphoreAcquireOptions): Promise<void> {
    const options: SemaphoreAcquireOptions = abortSignalOrOptions instanceof AbortSignal
      ? { abortSignal: abortSignalOrOptions }
      : abortSignalOrOptions ?? {};
    const abortSignal = options.abortSignal;

    if (abortSignal?.aborted) {
      throw abortError("Request aborted while waiting for semaphore");
    }
    if (this.count < this.limit) {
      this.count++;
      return;
    }

    const queuedAt = Date.now();
    return new Promise((resolve, reject) => {
      let isDone = false;

      const cleanup = () => {
        isDone = true;
        clearTimeout(timeoutTimer);
        abortSignal?.removeEventListener("abort", onAbort);
      };

      const remove = () => {
        const index = this.queue.indexOf(execute);
        if (index !== -1) this.queue.splice(index, 1);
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
      this.queue.push(execute);
      options.onQueued?.();
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) next(); // the slot goes straight to the next caller
    else this.count--;
  }

  /**
   * Runs a task with a slot. `queueTimeoutMs` bounds the wait for the slot only; give the task its own timeout.
   */
  async run<T>(
    task: () => Promise<T>,
    queueTimeoutMs: number,
    abortSignalOrOptions?: AbortSignal | SemaphoreAcquireOptions,
  ): Promise<T> {
    await this.acquire(queueTimeoutMs, abortSignalOrOptions);
    const abortSignal = abortSignalOrOptions instanceof AbortSignal ? abortSignalOrOptions : abortSignalOrOptions?.abortSignal;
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
