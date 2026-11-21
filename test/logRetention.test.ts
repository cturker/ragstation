import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSqliteCollectionRegistry } from "../src/collections/sqliteRegistry.js";
import { parseConfig, resolveConfig } from "../src/config.js";
import { pruneOperationalLogs } from "../src/server.js";

const DAY = 24 * 60 * 60_000;

describe("observability.logRetentionDays", () => {
  it("is off by default", () => {
    assert.equal(resolveConfig(parseConfig({})).logRetentionDays, null);
    assert.equal(resolveConfig(parseConfig({ observability: { logRetentionDays: 30 } })).logRetentionDays, 30);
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
