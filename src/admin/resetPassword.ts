import { fileURLToPath } from "node:url";
import { createSqliteCollectionRegistry } from "../collections/sqliteRegistry.js";
import { config } from "../config.js";
import { generatePassword, hashPassword } from "./passwordHash.js";
import { AdminUserError, normalizeUsername } from "./users.js";

/**
 * The way back when an admin password is lost (there is no e-mail reset): sets a new random password for a user
 * and prints it once. The user's sessions end at once, also on a running server (sessions are checked against the
 * user on every request). Run it where the server's data folder is: `npm run admin:reset-password -- <username>`,
 * or in Docker `docker compose exec backend node dist/admin/resetPassword.js <username>`.
 */
export async function resetAdminPassword(input: { registryPath: string; username: string }): Promise<string> {
  const username = normalizeUsername(input.username);
  if (!username) throw new Error(`Invalid username: ${input.username}`);
  const registry = createSqliteCollectionRegistry({ dbPath: input.registryPath });
  try {
    const user = await registry.getAdminUser(username);
    if (!user) {
      throw new AdminUserError("USER_NOT_FOUND", `There is no user named ${username}.`);
    }
    const password = generatePassword();
    await registry.updateAdminUser(user.tenantId, username, { passwordHash: await hashPassword(password) });
    return password;
  } finally {
    registry.close?.();
  }
}

async function main(): Promise<void> {
  const username = process.argv[2];
  if (!username) throw new Error("Usage: npm run admin:reset-password -- <username>");
  const password = await resetAdminPassword({ registryPath: config.registryPath, username });
  console.log(`New password for ${username} (shown once; change it after signing in):\n\n    ${password}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
