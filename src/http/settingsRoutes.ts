import type { Response, Router } from "express";
import type { ResolvedConfig } from "../config.js";
import type { IndexJobRunner } from "../indexing/jobRunner.js";
import {
  applySettings,
  describeSettings,
  effectiveSettings,
  SettingsValidationError,
  validateSettingsChange,
  type ServerSettingsStore,
} from "../settings.js";
import type { AdminSessionRecord } from "./adminAuth.js";
import { HttpError } from "./errors.js";

/**
 * GET/PUT /v1/admin/settings: the server's settings (admin panel: Settings). Everyone signed in reads them, admins
 * change them (manageSettings, action token). A saved value applies at once: it is put on the shared runtime
 * config every reader uses, and waiting index jobs start when the number of jobs at once was raised.
 */
export function registerSettingsRoutes(router: Router, deps: {
  store: ServerSettingsStore | null;
  runtimeConfig: ResolvedConfig;
  jobRunner?: IndexJobRunner;
}) {
  function requireStore(): ServerSettingsStore {
    if (!deps.store) throw new HttpError(500, "INTERNAL_ERROR", "Settings are not available.");
    return deps.store;
  }

  router.get("/settings", async (_req, res, next) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.json(describeSettings(await requireStore().listServerSettings()));
    } catch (error) {
      next(error);
    }
  });

  router.put("/settings", async (req, res: Response, next) => {
    try {
      const store = requireStore();
      const body = req.body as { values?: unknown } | undefined;
      if (!body || typeof body.values !== "object" || body.values === null || Array.isArray(body.values)) {
        throw new HttpError(400, "INVALID_REQUEST_BODY", "Send { values: { <setting>: <value or null> } }.");
      }
      const current = effectiveSettings(await store.listServerSettings());
      let changes;
      try {
        changes = validateSettingsChange(current, body.values as Record<string, unknown>);
      } catch (error) {
        if (error instanceof SettingsValidationError) {
          throw new HttpError(400, "INVALID_REQUEST_BODY", error.message, { issues: error.issues });
        }
        throw error;
      }
      const session = res.locals.adminSessionRecord as AdminSessionRecord | undefined;
      await store.saveServerSettings(changes, session?.username ?? "unknown");
      const stored = await store.listServerSettings();
      applySettings(deps.runtimeConfig, effectiveSettings(stored));
      deps.jobRunner?.pump?.();
      // The audit log names the changed settings (not their values).
      res.locals.auditDetails = { changedSettings: changes.map((change) => change.key) };
      res.json({ ...describeSettings(stored), changed: changes.map((change) => change.key) });
    } catch (error) {
      next(error);
    }
  });
}
