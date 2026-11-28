/**
 * Admin users: stored in the registry and managed in the admin panel (Users). The first admin is created on the
 * setup page with the one-time code the server prints while there is no user. One organisation per server: every
 * user belongs to the "default" tenant (tenant separation stays in the code, the product does not use it).
 */

export const ADMIN_ROLES = ["viewer", "operator", "admin"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

/** The tenant of every admin user (one organisation per server). */
export const DEFAULT_TENANT_ID = "default";

export type AdminUser = {
  /** Lower case, [a-z0-9._-]; never changes (the audit log names users by it). */
  username: string;
  passwordHash: string;
  role: AdminRole;
  tenantId: string;
  /** Raised on every password change: the user's sessions end at once. */
  credentialEpoch: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
};

export type AdminUserErrorCode = "USER_EXISTS" | "USER_NOT_FOUND" | "LAST_ADMIN";

export class AdminUserError extends Error {
  constructor(public readonly code: AdminUserErrorCode, message: string) {
    super(message);
    this.name = "AdminUserError";
  }
}

export interface AdminUserStore {
  countAdminUsers(): Promise<number>;
  getAdminUser(username: string): Promise<AdminUser | null>;
  listAdminUsers(tenantId: string): Promise<AdminUser[]>;
  /** The first admin (setup): created only while there is no user at all, in one step; null otherwise. */
  createFirstAdminUser(input: { username: string; passwordHash: string; tenantId: string }): Promise<AdminUser | null>;
  /** Throws USER_EXISTS. */
  createAdminUser(input: { username: string; passwordHash: string; role: AdminRole; tenantId: string; createdBy: string }): Promise<AdminUser>;
  /** Throws USER_NOT_FOUND, or LAST_ADMIN when it would leave the tenant without an admin (checked in the same step). */
  updateAdminUser(tenantId: string, username: string, patch: { role?: AdminRole; passwordHash?: string }): Promise<AdminUser>;
  /** Throws USER_NOT_FOUND or LAST_ADMIN. */
  deleteAdminUser(tenantId: string, username: string): Promise<void>;
}

export function isAdminUserStore(value: unknown): value is AdminUserStore {
  return Boolean(value) && typeof (value as AdminUserStore).getAdminUser === "function"
    && typeof (value as AdminUserStore).createFirstAdminUser === "function";
}

const USERNAME_PATTERN = /^[a-z0-9._-]{1,64}$/;

/** A username as stored (trimmed, lower case), or null when it has other characters or is too long. */
export function normalizeUsername(raw: string): string | null {
  const username = raw.trim().toLowerCase();
  return USERNAME_PATTERN.test(username) ? username : null;
}

export const USERNAME_RULE = "1-64 characters: letters, digits, dot, dash or underscore (stored in lower case)";
