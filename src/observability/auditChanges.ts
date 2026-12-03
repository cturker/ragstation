import { auditSafeText } from "./auditThrottle.js";

/** The longest string an audit row keeps as an old or new value. */
export const AUDIT_VALUE_MAX_CHARS = 200;

/**
 * A value for an audit row: strings are cut and cleaned, "no value" is null, and anything that is not a plain value
 * (an object or a list) is only "changed". Never pass a secret here.
 */
export function auditValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return auditSafeText(value, AUDIT_VALUE_MAX_CHARS);
  return typeof value === "number" || typeof value === "boolean" ? value : "changed";
}

/** A service address as the audit log keeps it: no user, password, query or fragment (a key can hide there). */
export function auditUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return auditSafeText(`${url.origin}${url.pathname}`, AUDIT_VALUE_MAX_CHARS);
  } catch {
    return "changed";
  }
}

/** One entry of an audit row's `changes`: what a setting was and what it is now. */
export function auditChange(from: unknown, to: unknown): { from: unknown; to: unknown } {
  return { from: auditValue(from), to: auditValue(to) };
}
