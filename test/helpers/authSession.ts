import { hashPassword } from "../../src/admin/passwordHash.js";
import type { AdminRole, AdminUserStore } from "../../src/admin/users.js";

/** The password of every user seedAdminUsers adds (long enough for the API's rule). */
export const TEST_PASSWORD = "test-password-123";

/** Adds users to the registry, as an admin would in the panel. A low scrypt cost keeps tests fast. */
export async function seedAdminUsers(
  users: AdminUserStore,
  entries: Array<{ username: string; role: AdminRole; tenantId?: string }>,
  password = TEST_PASSWORD,
): Promise<void> {
  const passwordHash = await hashPassword(password, { cost: 1024 });
  for (const entry of entries) {
    await users.createAdminUser({
      username: entry.username,
      passwordHash,
      role: entry.role,
      tenantId: entry.tenantId ?? "default",
      createdBy: "test",
    });
  }
}

/** Signs in and returns the session cookie ("name=value"). */
export async function loginAs(baseUrl: string, username: string, password = TEST_PASSWORD): Promise<string> {
  const response = await fetch(`${baseUrl}/v1/admin/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (response.status !== 200) throw new Error(`login ${username}: ${response.status} ${await response.text()}`);
  return response.headers.get("set-cookie")!.split(";")[0];
}

/** A single-use action token for one state-changing admin request. */
export async function actionToken(baseUrl: string, cookie: string, method: string, path: string): Promise<string> {
  const response = await fetch(`${baseUrl}/v1/admin/auth/action-token`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ method, path }),
  });
  const body = await response.json() as { actionToken?: string };
  if (!body.actionToken) throw new Error(`action token ${method} ${path}: ${response.status} ${JSON.stringify(body)}`);
  return body.actionToken;
}

/** A state-changing admin request with a fresh action token. */
export async function mutate(baseUrl: string, cookie: string, method: string, path: string, body?: unknown): Promise<Response> {
  const token = await actionToken(baseUrl, cookie, method, path.split("?")[0]);
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { cookie, "x-admin-action-token": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
