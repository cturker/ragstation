/**
 * Keeps a flood of security events (a wrong key sent in a loop, a password guessed over and over) from flooding the
 * audit log: per key at most `limit` rows per window. The next row let through says how many were left out
 * (`suppressed`). In memory and bounded: the oldest keys are dropped first (their left-out counts with them).
 */
export type AuditThrottle = {
  /** emit: write this row; suppressed: how many of this key were left out in its last window. */
  take(key: string, limit?: number): { emit: boolean; suppressed: number };
};

export function createAuditThrottle(options: { windowMs?: number; maxKeys?: number; now?: () => number } = {}): AuditThrottle {
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 1_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { windowStartMs: number; count: number; suppressed: number }>();

  return {
    take(key, limit = 1) {
      const nowMs = now();
      const entry = entries.get(key);
      if (entry && nowMs - entry.windowStartMs < windowMs) {
        if (entry.count < limit) {
          entry.count += 1;
          return { emit: true, suppressed: 0 };
        }
        entry.suppressed += 1;
        return { emit: false, suppressed: 0 };
      }
      // A new window: the key moves to the end, so the map's first keys are the oldest.
      entries.delete(key);
      while (entries.size >= maxKeys) entries.delete(entries.keys().next().value!);
      entries.set(key, { windowStartMs: nowMs, count: 1, suppressed: 0 });
      return { emit: true, suppressed: entry?.suppressed ?? 0 };
    },
  };
}

/**
 * Takes a row from several throttles in order, most specific first (this caller, then its address, then everyone):
 * a row is written only when every level lets it through; a level that refuses stops the check, so the broader
 * levels are not used up. Rotating tokens, websites or names therefore still hits the address's and the global limit.
 */
export function takeLayered(throttle: AuditThrottle, levels: ReadonlyArray<readonly [key: string, limit: number]>): { emit: boolean; suppressed: number } {
  let suppressed = 0;
  for (const [key, limit] of levels) {
    const taken = throttle.take(key, limit);
    if (!taken.emit) return { emit: false, suppressed: 0 };
    suppressed += taken.suppressed;
  }
  return { emit: true, suppressed };
}

/** Control characters out (they could fake lines in a log viewer), cut to `max`. */
export function auditSafeText(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, max);
}
