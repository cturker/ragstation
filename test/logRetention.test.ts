import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { config, type ResolvedConfig } from "../src/config.js";
import { applySettings, effectiveSettings } from "../src/settings.js";

/** The config with the log retention an admin set in the panel (Settings > Housekeeping). */
function withRetention(logRetentionDays: number | null): ResolvedConfig {
  const runtimeConfig = structuredClone(config);
  applySettings(runtimeConfig, effectiveSettings(logRetentionDays === null ? [] : [{ key: "logRetentionDays", value: logRetentionDays, updatedAt: "", updatedBy: "" }]));
  return runtimeConfig;
}
import { createMaintenanceCycle, pruneOperationalLogs } from "../src/server.js";

const DAY = 24 * 60 * 60_000;

describe("log retention (Settings > Housekeeping)", () => {
  it("is off by default", () => {
    assert.equal(withRetention(null).logRetentionDays, null);
    assert.equal(withRetention(30).logRetentionDays, 30);
  });

  it("deletes operational log entries (the audit log's source) older than the retention, and nothing when off", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      const now = Date.parse("2026-11-21T12:00:00.000Z");
      for (const [daysAgo, requestId] of [[40, "old"], [10, "recent"], [0, "today"]] as const) {
        await registry.appendOperationalLog!({
          timestamp: new Date(now - daysAgo * DAY).toISOString(),
          tenantId: "t",
          requestId,
          operation: "retrieve",
          status: "succeeded",
        });
      }
      const log = { log: () => {}, error: () => {} };
      assert.equal(await pruneOperationalLogs({ registry, runtimeConfig: { logRetentionDays: null }, log, now: () => now }), 0);
      assert.equal(await pruneOperationalLogs({ registry, runtimeConfig: { logRetentionDays: 30 }, log, now: () => now }), 1);
      const audit = await registry.listAuditLog!({ tenantId: "t", userId: "u", requestId: "r" }, {});
      assert.deepEqual(audit.auditLog.map((entry) => entry.requestId).sort(), ["recent", "today"]);
    } finally {
      registry.close?.();
    }
  });
});

describe("the maintenance cycle is the one cleanup schedule", () => {
  const quiet = { log: () => {}, error: () => {} };
  const noRunner = { resumeQueued: async () => 0 };

  async function appendLog(registry: ReturnType<typeof createSqliteCollectionRegistry>, timestamp: number, requestId: string) {
    await registry.appendOperationalLog!({
      timestamp: new Date(timestamp).toISOString(),
      tenantId: "t",
      requestId,
      operation: "retrieve",
      status: "succeeded",
    });
  }

  const requestIds = async (registry: ReturnType<typeof createSqliteCollectionRegistry>) => (
    await registry.listAuditLog!({ tenantId: "t", userId: "u", requestId: "r" }, {})
  ).auditLog.map((entry) => entry.requestId).sort();

  it("cleans retired collections on every run and prunes old logs once a day, only when logRetentionDays is set", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      let clock = Date.parse("2026-11-21T12:00:00.000Z");
      await appendLog(registry, clock - 40 * DAY, "old");
      await appendLog(registry, clock, "today");
      let cleanups = 0;
      const cycle = createMaintenanceCycle({
        registry,
        jobRunner: noRunner,
        runtimeConfig: withRetention(30),
        log: quiet,
        now: () => clock,
        cleanupRetiredPhysicalCollectionsFn: async () => { cleanups += 1; return 0; },
      });

      await cycle();
      assert.equal(cleanups, 1, "retired collections are cleaned on each run");
      assert.deepEqual(await requestIds(registry), ["old", "today"], "startup pruned already; the first prune is a day later");

      clock += DAY;
      await cycle();
      assert.equal(cleanups, 2);
      assert.deepEqual(await requestIds(registry), ["today"], "a day later the old entry is deleted");

      await appendLog(registry, clock - 45 * DAY, "old-again");
      clock += 60_000;
      await cycle();
      assert.deepEqual(await requestIds(registry), ["old-again", "today"], "not pruned again within the day");
    } finally {
      registry.close?.();
    }
  });

  it("never prunes when logRetentionDays is off, and a failing step does not stop the others or throw", async () => {
    const registry = createSqliteCollectionRegistry({ dbPath: ":memory:" });
    try {
      let clock = Date.parse("2026-11-21T12:00:00.000Z");
      await appendLog(registry, clock - 400 * DAY, "ancient");
      const errors: unknown[][] = [];
      let cleanups = 0;
      const cycle = createMaintenanceCycle({
        registry,
        jobRunner: { resumeQueued: async () => { throw new Error("resume boom"); } },
        runtimeConfig: withRetention(null),
        log: { log: () => {}, error: (...args: unknown[]) => { errors.push(args); } },
        now: () => clock,
        cleanupRetiredPhysicalCollectionsFn: async () => { cleanups += 1; throw new Error("cleanup boom"); },
      });
      clock += 30 * DAY;
      await cycle();
      await cycle();
      assert.equal(cleanups, 2);
      assert.equal(errors.filter((args) => String(args[0]).includes("Resuming orphaned")).length, 2);
      assert.equal(errors.filter((args) => String(args[0]).includes("retired physical collections")).length, 2);
      assert.deepEqual(await requestIds(registry), ["ancient"]);
    } finally {
      registry.close?.();
    }
  });
});
