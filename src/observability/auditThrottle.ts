/**
 * Keeps a flood of the same security event (a wrong key sent in a loop, a password guessed over and over) from
 * flooding the audit log: per key at most one row per window. The next row of that key says how many were left out
 * (`suppressed`). In memory and bounded: the oldest keys are dropped first (their left-out counts with them).
 */
export type AuditThrottle = {
  /** emit: write this row; suppressed: how many of this key were left out since the last row written. */
  take(key: string): { emit: boolean; suppressed: number };
};

export function createAuditThrottle(options: { windowMs?: number; maxKeys?: number; now?: () => number } = {}): AuditThrottle {
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 1_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { windowStartMs: number; suppressed: number }>();

  return {
    take(key) {
      const nowMs = now();
      const entry = entries.get(key);
      if (entry && nowMs - entry.windowStartMs < windowMs) {
        entry.suppressed += 1;
        return { emit: false, suppressed: 0 };
      }
      // A new window: the key moves to the end, so the map's first keys are the oldest.
      entries.delete(key);
      while (entries.size >= maxKeys) entries.delete(entries.keys().next().value!);
      entries.set(key, { windowStartMs: nowMs, suppressed: 0 });
      return { emit: true, suppressed: entry?.suppressed ?? 0 };
    },
  };
}
